import { useEffect, useState } from "react";
import { JsonReport, type ReportSection } from "@/components/json-report";
import { ReportSkeleton } from "@/components/skeletons";

export function HomePage({ go, version, org }: { go: (p: string) => void; version: number; org: string }) {
  const [sections, setSections] = useState<ReportSection[] | null>(null);
  const [err, setErr] = useState("");
  const [filters, setFilters] = useState<Record<string, string>>({});
  useEffect(() => { setFilters({}); }, [org]);
  const query = new URLSearchParams({ org, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) }).toString();
  useEffect(() => {
    let alive = true;
    setSections(null);
    setErr("");
    fetch(`/api/home?${query}`)
      .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error((await r.json().catch(() => ({}))).error || `${r.status}`))))
      .then((d) => alive && setSections(Array.isArray(d?.sections) ? d.sections : []))
      .catch((e) => alive && setErr(e.message));
    return () => { alive = false; };
  }, [version, query]);
  if (err) return <p className="text-sm text-red-700">{err}</p>;
  if (!sections) return <ReportSkeleton />;
  return <JsonReport sections={sections} go={go} onFilter={(key, value) => setFilters((f) => ({ ...f, [key]: value }))} />;
}
