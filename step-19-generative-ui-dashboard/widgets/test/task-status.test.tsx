import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isBuilding, TaskStatus } from "../task-status/TaskStatus";
import { builtReport, runningReport } from "./report-status";

const render = (data: typeof runningReport, onRefresh?: () => void) => renderToStaticMarkup(<TaskStatus data={data} onRefresh={onRefresh} />);

describe("TaskStatus", () => {
  it("shows progress while the report is built, with a way to check again", () => {
    const html = render(runningReport, () => {});
    expect(html).toContain("3 of 12 months read");
    expect(html).toContain('aria-valuenow="3"');
    expect(html).toContain("width:25%");
    expect(html).toContain("Check again");
    expect(html).not.toContain("Top products");
  });

  it("then shows the finished report in its place", () => {
    const html = render(builtReport("Desk lamp"));
    expect(html).not.toContain('role="progressbar"');
    expect(html).toContain("Built, waiting for approval");
    expect(html).toContain("30.00");
    expect(html).toMatch(/Best month<\/h2><p class="figure">2026-03</);
    expect(html).toContain("Desk lamp");
  });

  it("says why a cancelled report stopped, with no progress bar or button", () => {
    const html = render({ ...runningReport, status: "refused", finished: true, reason: "Cancelled by an owner or admin before it was built." }, () => {});
    expect(html).toContain("Cancelled by an owner or admin before it was built.");
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain("<button");
  });

  it("says it waits for a confirmation, and stops polling by itself meanwhile", () => {
    const waiting = { ...runningReport, waiting_for_confirmation: true };
    expect(render(waiting)).toContain("needs to confirm it");
    expect(isBuilding(waiting)).toBe(false);
    expect(isBuilding(runningReport)).toBe(true);
    expect(isBuilding(builtReport("x"))).toBe(false);
  });
});
