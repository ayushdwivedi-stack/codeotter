import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { JsonReport, type ReportSection } from "./json-report";

const sections: ReportSection[] = [
  { id: "stats", kind: "stats", title: "This week", items: [{ label: "Reviews", value: 12, unit: "PRs", hint: "last 7 days", action: { label: "Open", path: "/reviews" } }] },
  { id: "table", kind: "table", title: "Open pull requests", columns: ["PR", "Verdict"], rows: [[{ text: "#7 fix totals", path: "/review?pr=7" }, { text: "Approved", tone: "ok" }]] },
  { id: "links", kind: "links", title: "More", items: [{ label: "Docs", href: "https://docs.codeotter.io/docs" }] },
];

describe("JsonReport", () => {
  it("renders every section kind from server JSON", () => {
    render(<JsonReport sections={sections} go={() => {}} />);
    expect(screen.getByText("This week")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("Open pull requests")).toBeInTheDocument();
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute("href", "https://docs.codeotter.io/docs");
  });

  it("routes in-app paths through go()", () => {
    const go = vi.fn();
    render(<JsonReport sections={sections} go={go} />);
    fireEvent.click(screen.getByText("#7 fix totals"));
    expect(go).toHaveBeenCalledWith("/review?pr=7");
  });

  it("renders sections whose lists are missing instead of crashing", () => {
    const broken = [
      { id: "s", kind: "stats", title: "Stats" },
      { id: "t", kind: "table", title: "Table", empty: "Nothing here" },
      { id: "l", kind: "links", title: "Links" },
    ] as unknown as ReportSection[];
    render(<JsonReport sections={broken} go={() => {}} />);
    expect(screen.getByText("Stats")).toBeInTheDocument();
    expect(screen.getByText("Table")).toBeInTheDocument();
    expect(screen.getByText("Links")).toBeInTheDocument();
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
  });

  it("shows the empty text when a table has no rows", () => {
    render(<JsonReport sections={[{ id: "t", kind: "table", title: "Nothing", columns: ["A"], rows: [], empty: "No rows yet" }]} go={() => {}} />);
    expect(screen.getByText("No rows yet")).toBeInTheDocument();
  });

  it("draws a bars section as one SVG bar per item", () => {
    render(<JsonReport sections={[{ id: "v", kind: "bars", title: "Review volume", items: [{ label: "1 Nov", value: 2 }, { label: "2 Nov", value: 0 }, { label: "3 Nov", value: 5 }] }]} go={() => {}} />);
    const chart = screen.getByRole("img", { name: "1 Nov: 2, 2 Nov: 0, 3 Nov: 5" });
    expect(chart.querySelectorAll("rect")).toHaveLength(3);
    expect(screen.getByText("Review volume")).toBeInTheDocument();
    expect(screen.getByText("1 Nov")).toBeInTheDocument();
  });
});
