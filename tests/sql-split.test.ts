import { describe, expect, it } from "vitest";
import { splitSqlStatements } from "./helpers/sql-split";
import { testDatabaseCreatedAt } from "./helpers/test-db";

describe("MySQL statement splitter (test harness)", () => {
  it("splits on semicolons outside quotes and comments", () => {
    expect(splitSqlStatements("CREATE TABLE a (x INT);\n-- a; comment\nINSERT INTO a VALUES (1); INSERT INTO b VALUES ('x;y', \"q;\", `c;d`); /* ; */ SELECT 1"))
      .toEqual(["CREATE TABLE a (x INT)", "-- a; comment\nINSERT INTO a VALUES (1)", "INSERT INTO b VALUES ('x;y', \"q;\", `c;d`)", "/* ; */ SELECT 1"]);
    expect(splitSqlStatements("INSERT INTO t VALUES ('it''s; fine', 'back\\'slash;');")).toEqual(["INSERT INTO t VALUES ('it''s; fine', 'back\\'slash;')"]);
  });

  it("keeps trigger bodies (BEGIN ... END with IF, CASE, nested blocks) together", () => {
    const trigger = `CREATE TRIGGER t1 BEFORE INSERT ON A FOR EACH ROW BEGIN
  DECLARE x INT DEFAULT 0;
  SET x = CASE WHEN NEW.a = 1 THEN 1 ELSE 2 END;
  IF x = 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'NOPE; really'; END IF;
  inner_block: BEGIN SET x = 3; END inner_block;
  CASE x WHEN 3 THEN SET x = 4; ELSE SET x = 5; END CASE;
  WHILE x < 10 DO SET x = x + 1; END WHILE;
END`;
    const index = "CREATE UNIQUE INDEX u ON A ((CASE WHEN status = 'P' THEN a END), (CASE WHEN status = 'P' THEN b END))";
    expect(splitSqlStatements(`${trigger};\n${index};\nSELECT 1;`)).toEqual([trigger, index, "SELECT 1"]);
  });

  it("treats BEGIN; as a transaction, honours -- @statement and DELIMITER", () => {
    expect(splitSqlStatements("BEGIN; UPDATE a SET x = 1; COMMIT;")).toEqual(["BEGIN", "UPDATE a SET x = 1", "COMMIT"]);
    expect(splitSqlStatements("SELECT 1\n-- @statement\nSELECT 2")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(splitSqlStatements("DELIMITER $$\nCREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @x = 1; END$$\nDELIMITER ;\nSELECT 3;"))
      .toEqual(["CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @x = 1; END", "SELECT 3"]);
  });

  it("drops empty and comment-only statements", () => {
    expect(splitSqlStatements(";;\n-- only a comment\n;  ;")).toEqual([]);
  });

  it("reads the creation stamp from harness database names", () => {
    const at = new Date("2026-12-24T10:00:00Z");
    const name = `hrms_t_assets_1234_${Math.floor(at.getTime() / 1000).toString(36)}abc123`;
    expect(testDatabaseCreatedAt(name)?.toISOString()).toBe(at.toISOString());
    expect(testDatabaseCreatedAt("hrms_t_manual")).toBeNull();
  });
});
