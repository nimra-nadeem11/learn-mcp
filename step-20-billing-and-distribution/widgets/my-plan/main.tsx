import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/stockroom.css";
import { DataTable, KpiCard, KpiRow } from "../shared/components.tsx";
import type { MyPlan } from "../shared/types.ts";
import { useToolResult } from "../shared/use-tool-result.ts";

// MyPlan: the screen for get_my_plan (step 20). The company's plan, this month's
// units used and left, and the plans on offer.
//
// There is NO checkout in it, and no card field: payment happens only on Stripe's
// own page, outside the chat (book lesson 20.15). The one button asks the host to
// open the billing page in the browser (app.openLink); a host may show its own
// "open this link?" prompt first. A build without upgrade links shows no button.

function MyPlanScreen() {
  const { app, data, toolError, connectError } = useToolResult<MyPlan>("Stockroom plan");
  const [linkProblem, setLinkProblem] = useState<string | null>(null);

  if (connectError) return <p className="error">This screen couldn't connect to the chat. The answer above has the same plan and usage as text.</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="muted">Loading your plan…</p>;

  const percent = data.unitsLimit > 0 ? Math.min(100, Math.round((data.unitsUsed / data.unitsLimit) * 100)) : 0;
  const full = data.unitsLeft === 0;

  const openBilling = async () => {
    if (!app || !data.upgradeUrl) return;
    setLinkProblem(null);
    try {
      const { isError } = await app.openLink({ url: data.upgradeUrl });
      if (isError) setLinkProblem(`The chat didn't open the link. Open ${data.upgradeUrl} in your browser.`);
    } catch {
      setLinkProblem(`The chat didn't open the link. Open ${data.upgradeUrl} in your browser.`);
    }
  };

  return (
    <main>
      <h1>
        {data.planName} plan{data.priceUsd ? ` · $${data.priceUsd} a month` : ""}
      </h1>
      <KpiRow title={`Usage in ${data.month}`}>
        <KpiCard label="Units used" value={data.unitsUsed.toLocaleString("en-US")} />
        <KpiCard label="Units left" value={data.unitsLeft.toLocaleString("en-US")} />
        <KpiCard label="Monthly limit" value={data.unitsLimit.toLocaleString("en-US")} note={`Starts again ${data.resetsAt.slice(0, 10)}`} />
      </KpiRow>
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Units used this month">
        <div className="progress-bar" style={{ width: `${percent}%` }} />
      </div>
      <p className={full ? "error" : "muted"}>
        {full ? "The limit is reached: tool calls are refused until the units start again or the plan changes." : `${percent}% of this month's units used.`}
      </p>
      {data.plans.length > 0 && (
      <DataTable
        title="Plans"
        columns={[
          { key: "name", label: "Plan" },
          { key: "units", label: "Units a month", numeric: true },
          { key: "price", label: "Price" },
        ]}
        rows={data.plans.map((p) => ({
          name: p.id === data.plan ? `${p.name} (yours)` : p.name,
          units: p.units.toLocaleString("en-US"),
          price: p.priceUsd ? `$${p.priceUsd} a month` : "Free",
        }))}
      />
      )}
      {data.upgradeUrl && (
        <p>
          <button className="primary" type="button" onClick={openBilling} disabled={!app}>
            Open the billing page
          </button>{" "}
          <span className="muted">Opens in your browser. Payment is on Stripe's page, never in the chat.</span>
        </p>
      )}
      {linkProblem && <p className="error">{linkProblem}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MyPlanScreen />
  </StrictMode>,
);
