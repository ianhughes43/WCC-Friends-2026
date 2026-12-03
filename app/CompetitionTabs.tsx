"use client";

import { ReactNode, useEffect, useState } from "react";

type TabKey = "overall" | "squid" | "tour" | "history";

type CompetitionTabsProps = {
  initialTab?: TabKey;
  overall: ReactNode;
  squid: ReactNode;
  tour: ReactNode;
  history: ReactNode;
};

const validTabs: TabKey[] = ["overall", "squid", "tour", "history"];

export default function CompetitionTabs({ overall, squid, tour, history, initialTab = "overall" }: CompetitionTabsProps) {
  const [active, setActive] = useState<TabKey>(initialTab);

  useEffect(() => {
    const url = new URL(window.location.href);
    const queryTab = url.searchParams.get("tab") as TabKey;
    const hash = url.hash.slice(1) as TabKey;
    if (validTabs.includes(queryTab)) setActive(queryTab);
    else if (validTabs.includes(hash)) setActive(hash);
  }, []);

  function changeTab(tab: TabKey) {
    setActive(tab);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    url.hash = "";
    window.history.replaceState(null, "", url.toString());
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <>
      <nav className="tabs" role="tablist" aria-label="WCC competitions">
        <button
          type="button"
          className={active === "overall" ? "tab active" : "tab"}
          onClick={() => changeTab("overall")}
          role="tab"
          aria-selected={active === "overall"}
        >
          <span>🏆</span> Overall League
        </button>
        <button
          type="button"
          className={active === "squid" ? "tab active squidTab" : "tab squidTab"}
          onClick={() => changeTab("squid")}
          role="tab"
          aria-selected={active === "squid"}
        >
          <span>🦑</span> Squid
        </button>
        <button
          type="button"
          className={active === "tour" ? "tab active tourTab" : "tab tourTab"}
          onClick={() => changeTab("tour")}
          role="tab"
          aria-selected={active === "tour"}
        >
          <span>⛳</span> The Tour
        </button>
        <button type="button" className={active === "history" ? "tab active" : "tab"} onClick={() => changeTab("history")} role="tab" aria-selected={active === "history"}>
          <span>📊</span> GW History
        </button>
      </nav>

      <div className="tabPanel" role="tabpanel">
        {active === "overall" && overall}
        {active === "squid" && squid}
        {active === "tour" && tour}
        {active === "history" && history}
      </div>
    </>
  );
}
