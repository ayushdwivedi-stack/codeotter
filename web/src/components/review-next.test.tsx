import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { JsonReport, type ReportSection } from "./json-report";
import { ReportSkeleton } from "./skeletons";

const next: ReportSection = {
  id: "next", kind: "table", title: "Review next",
  columns: ["#", "Pull request", "Repository", "Priority", "Risk", "Blast radius", "Gates", "Reviewers", "Waiting", "Size", "Group"],
  rows: [
    [1, { text: "#12 auth", path: "/review?pr=12" }, "acme/api", { text: "64", mono: true, info: "risk 90 × 0.4: +36" }, { text: "90", tone: "bad" }, { text: "60", tone: "warn" }, { text: "1/3 failed", tone: "warn" }, { text: "no reviewer · suggested alice", tone: "warn" }, { text: "overdue · 3d", tone: "bad" }, "+120 −4 · 3 files", { text: "#40", tone: "info" }],
    [2, { text: "#13 deps", path: "/review?pr=13" }, "acme/api", { text: "12", mono: true }, { text: "unscored", tone: "muted" }, "", "", { text: "bob", tone: "info" }, { text: "at risk · 20h", tone: "warn" }, "+3 −1 · 1 file", ""],
  ],
  filter: { key: "reviewer", label: "Reviewer", value: "", options: [{ value: "", label: "All reviewers" }, { value: "~none", label: "No reviewer" }, { value: "bob", label: "bob" }] },
};
const workload: ReportSection = { id: "workload", kind: "table", title: "Reviewer workload", columns: ["Reviewer", "Pending", "At risk", "Overdue", "Oldest"], rows: [[{ text: "No reviewer", tone: "warn" }, 1, 0, { text: "1", tone: "bad" }, "3d"], ["bob", 1, { text: "1", tone: "warn" }, 0, "20h"]] };

describe("Review next", () => {
  it("draws ranked rows with badges for risk, SLA, reviewers and unscored", () => {
    render(<JsonReport sections={[next, workload]} go={() => {}} />);
    expect(screen.getByText("Review next")).toBeTruthy();
    expect(screen.getByText("overdue · 3d").className).toContain("bg-red-50");
    expect(screen.getByText("at risk · 20h").className).toContain("bg-amber-50");
    expect(screen.getByText("no reviewer · suggested alice").className).toContain("bg-amber-50");
    expect(screen.getAllByText("bob")[0].className, "a pending request").toContain("bg-blue-50");
    expect(screen.getByText("unscored").className).toContain("bg-neutral-50");
    expect(screen.getByText("#12 auth")).toBeTruthy();
    expect(screen.getByText("Reviewer workload")).toBeTruthy();
    expect(screen.queryByLabelText("Reviewer"), "no filter control without a page that handles it").toBeNull();
  });
  it("offers the server's reviewer filter and reports the pick", () => {
    const onFilter = vi.fn();
    render(<JsonReport sections={[next]} go={() => {}} onFilter={onFilter} />);
    const select = screen.getByLabelText("Reviewer") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["All reviewers", "No reviewer", "bob"]);
    fireEvent.change(select, { target: { value: "~none" } });
    expect(onFilter).toHaveBeenCalledWith("reviewer", "~none");
  });
  it("has a skeleton with the Review next table first, then the workload", () => {
    const { container } = render(<ReportSkeleton />);
    const tables = container.querySelectorAll("table");
    expect(tables.length).toBe(4);
    expect(tables[0].querySelectorAll("thead th").length).toBe(11);
    expect(tables[1].querySelectorAll("thead th").length).toBe(5);
  });
});
