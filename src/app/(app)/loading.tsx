import { Spinner } from "@/components/ui";

export default function AppLoading() {
  return (
    <div className="py-16">
      <Spinner label="Loading..." />
    </div>
  );
}
