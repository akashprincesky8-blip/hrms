# Attendance devices and the punch log

Nypun HRMS accepts punches from four kinds of device:

| Device type          | How it punches                                                                 |
| -------------------- | ------------------------------------------------------------------------------ |
| `FACE_KIOSK`         | A phone or tablet running `/clock`. Face is verified on the server. Uses `/api/punch`. |
| `BIOMETRIC_MACHINE`  | A fingerprint or face terminal. It pushes punches to `/api/devices/punches`.   |
| `RFID_READER`        | A card reader. Same push contract.                                             |
| `PIN_TERMINAL`       | A hardware PIN terminal. Same push contract. (The browser-based PIN terminal `/attendance-app` is not a device. It signs in with an employee code and PIN.) |

Every punch from every source (mobile app, PIN terminal, face kiosk, machine push, CSV import) is stored once in the **punch log** (`PunchLog`). The attendance day (`AttendanceRecord`) is built from it. Raw log rows are append-only. The database refuses to delete them or to change their device, code, time, direction, source or dedupe key. Only the processing fields (status, linked attendance, error) change.

## Important: connecting a vendor machine

This is **our own JSON contract**. Nypun HRMS does not emulate any vendor's protocol, SDK or cloud service, and it does not poll machines. To use an attendance machine, something on your side must send its punches to the endpoint below:

- a machine whose firmware can push HTTP/JSON to a configurable URL, set up to match this contract, or
- a small bridge program on your network. It reads punches from the machine with the vendor's own tools or SDK and posts them here.

Until that push or bridge is configured, you can upload the machine's export file with the [CSV import](#csv-import).

## Registering a machine

Settings → Face attendance & devices → **Register device** (Admin; `/settings?section=devices` opens that tab, and the Attendance devices page links to it). Choose the device type, the direction, and optionally the vendor, model, serial number (unique within the company), IP address (IPv4 or IPv6) and the heartbeat interval in minutes (default 15). The device key is shown **once**. Store it in the machine or bridge configuration. Only a hash of it is kept, and you can issue a new key at any time with "New key", which stops the old one immediately.

### Direction

| Device direction | Punch direction stored                                        |
| ---------------- | ------------------------------------------------------------- |
| `IN`             | always `IN`, whatever the machine sends                       |
| `OUT`            | always `OUT`, whatever the machine sends                      |
| `BOTH`           | the `direction` the machine sends, otherwise `UNKNOWN`        |

Use `IN` and `OUT` for separate entry and exit readers at a gate.

## Pushing punches

```
POST /api/devices/punches
x-device-key: pdev_…
Content-Type: application/json

{
  "punches": [
    { "employeeCode": "NYP0042", "punchedAt": "2026-12-24T09:02:11+05:30", "direction": "IN" },
    { "employeeCode": "NYP0042", "punchedAt": "2026-12-24T18:04:57+05:30" }
  ]
}
```

- `employeeCode`: the employee code in HRMS. It is matched case-insensitively within the device's company only.
- `punchedAt`: ISO 8601 **with a UTC offset** (`Z` or `+05:30`). A time more than 5 minutes in the future is refused. Check the machine clock.
- `direction`: optional, `IN` or `OUT`. It is used only by `BOTH` devices.
- 1 to 1000 punches per request. Face-kiosk keys are refused (HTTP 403).

The response has one result per row, in the same order:

```json
{
  "device": "GATE-1",
  "summary": { "received": 2, "stored": 2, "resent": 0, "processed": 2, "duplicate": 0, "unmatched": 0, "error": 0, "invalid": 0 },
  "results": [
    { "index": 0, "employeeCode": "NYP0042", "punchedAt": "2026-12-24T03:32:11.000Z", "id": "…", "status": "PROCESSED",
      "resent": false, "direction": "IN", "duplicateOfId": null, "attendanceId": "…", "error": null }
  ]
}
```

| Row status  | Meaning                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| `PROCESSED` | Applied to the employee's attendance day (`attendanceId`).                            |
| `DUPLICATE` | Same employee within the company's duplicate window (`duplicatePunchMinutes`, default 2) of an earlier punch. Kept, not applied. `duplicateOfId` names the original. |
| `UNMATCHED` | No employee has this code in the company. Kept, and listed under "Unknown codes" so HR can fix it. |
| `ERROR`     | Stored but not applied, with a readable `error`. Examples: the payroll month is processing or completed, attendance for the month is locked, approved leave exists for that day, the employee is not active, or an OUT punch had no check-in. |
| `INVALID`   | Bad time format or a future time. Not stored.                                         |

A refused row never fails the rest of the batch.

### Dedupe and retries

Each punch has a dedupe key: `sha256(deviceId | employeeCode | punchedAt in epoch milliseconds)`. Sending the same batch again (after a timeout, or if the bridge re-reads the machine) stores nothing twice. Those rows come back with `"resent": true` and their original status. A bridge can therefore safely re-send everything since its last confirmed upload.

### How punches become attendance

The company timezone decides the calendar day. Night shifts follow the same rules as the mobile punch:

- `IN`: starts the day. A punch in the early-morning tail of last night's shift belongs to last night. A later IN on the same day keeps the first IN.
- `OUT`: closes today's check-in, or last night's night-shift check-in (up to 12 hours after the shift ends). The latest OUT wins. An OUT with nothing to close is stored as `ERROR` ("OUT punch with no check-in…"). Hours are never invented.
- `UNKNOWN` (a `BOTH` device that sent no direction): the first punch of the attendance day is IN and later punches move the OUT ("first IN, last OUT").

Status, late minutes, early leave, worked minutes and overtime are computed exactly as for an app punch (`computePunchPair`). Overtime logs follow the company's OT rules.

## CSV import

Attendance → Devices → **Import a machine export**, available to HR and Admin. Choose the machine the file came from. Up to 2 MB and 20,000 rows.

```
Employee Code,Date Time,Direction
NYP0042,2026-12-24 09:02:11,IN
NYP0042,24/12/2026 18:04,OUT
NYP0043,2026-12-24T09:10:00+05:30,
```

- Columns: employee code, date-time, optional direction (`IN`/`OUT`/`I`/`O`). The separator is a comma or a semicolon. Quoted cells are allowed. A header line is skipped.
- Date-time: ISO with an offset, or **company local time** as `YYYY-MM-DD HH:mm[:ss]` or day-first `DD-MM-YYYY HH:mm[:ss]` / `DD/MM/YYYY HH:mm[:ss]`.
- Rows go through the same pipeline as a push: the same dedupe key (so re-importing a file is harmless), direction rules, duplicate window and processing. Every import gets an `importBatch` id. The response lists the counts, the bad lines and the rows that need attention.
- An import does not count as a heartbeat from the machine.

## Heartbeat and offline alerts

```
POST /api/devices/heartbeat
x-device-key: pdev_…
```

The response is `{ ok, device, serverTime, heartbeatIntervalMin }`. Any device type may send heartbeats, and every push also counts as one. A device is **offline** when no heartbeat, push or kiosk request has arrived within **2 × its heartbeat interval**. "Never connected" devices are shown but never alerted.

A face phone sends this heartbeat itself while `/clock` is open: every 5 minutes (or every half heartbeat interval, if that is shorter), when the screen wakes up and when the network comes back. Opening `/clock` also counts. So a gate phone shows **online** while it is ready to scan, and **offline** when it is switched off, `/clock` is closed or it has no internet. If the gate phones are switched off every night, set their heartbeat interval to cover the night (for example 720 minutes) to avoid a daily offline alert.

`POST /api/devices/health/check` is the scheduled check. Call it from a cron job with `Authorization: Bearer $CRON_SECRET`, the same secret as `/api/tasks/reminders` (at least 24 characters). Every few minutes is enough. ADMIN and HR users are notified **once per outage**. The alert time is stored on the device and cleared as soon as the device is seen again, so the next outage alerts again.

`GET /api/devices/health` (HR and Admin) lists the devices with their status, last heartbeat, last activity and the last 24 hours of punch counts: `last24h` by status, and `recorded24h` = `{ IN, OUT }`, the applied check-ins and check-outs.

The **Attendance devices** page (HR and Admin) shows the same: which device records what (check-in only, check-out only, in & out), whether it is online, when it was last seen and the last day's check-ins and check-outs. It also lists the month's punch exceptions to fix before payroll (a check-in with no check-out usually means someone did not scan on the check-out phone) and the raw punch log. The CSV import and the unknown-codes list appear only when an attendance machine (biometric, RFID or PIN terminal) is registered.

## Reports and corrections

- `GET /api/devices/exceptions?month=YYYY-MM` (HR and Admin, plant-scoped) lists, per employee and day: IN without OUT, OUT without IN, punches on a day marked absent or on leave, duplicate punches, punches that could not be applied, and unknown codes.
- `GET /api/devices/punches` (HR and Admin, plant-scoped) shows recent raw logs. You can filter by `deviceId`, `status`, `code`, `importBatch` and `limit`.
- `POST /api/attendance/corrections` (HR and Admin, plant-scoped): `{ employeeId, date, checkIn?, checkOut?, status?, reason }`. Times are company-local `HH:MM`, and `null` clears one. A reason of at least 10 characters is required. The day is recomputed and the old and new values are stored. Corrections are refused in a payroll month that is processing or completed, and while the month's attendance is locked. Nobody can correct their own day. `GET` returns the history.

## Security notes

- A device key is a credential. Keep it in the machine or bridge only, and rotate it if the bridge host is replaced.
- Machine keys cannot use the face-kiosk endpoints, and face-kiosk keys cannot push machine punches.
- Requests are rate-limited per device (240 a minute). Send batches rather than one request per punch.
- Punch logs are tenant-scoped. A code is matched only against the device's own company.
