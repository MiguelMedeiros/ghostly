import { Fragment, useState } from "react";
import { bootListMs, bootSteps } from "@ghostly/browser/shared/bootMarks";
import { Row } from "../layout";
import { useI18n } from "../../contexts/I18nContext";

/**
 * Settings › About: how long this start took to show the chats, and each step of it behind the ⓘ (the page's own
 * marks, packages/browser/src/shared/bootMarks.ts), so a slow start on a phone can be read and copied from here. Step
 * names and times only, nothing of a chat or a key. Read as the page opens: the start is over by then. Where nothing of
 * the start was measured, there is no row.
 */
export function StartTimesRow() {
  const { t } = useI18n();
  const [steps] = useState(() => bootSteps());
  if (!steps.length) return null;
  const list = bootListMs(steps);
  const seconds = list === null ? null : new Intl.NumberFormat(t.language, { style: "unit", unit: "second", unitDisplay: "short", maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(list / 1000);
  return (
    <Row
      label={t("settings.startTime")}
      value={seconds === null ? undefined : <span data-testid="settings-start-time">{seconds}</span>}
      info={<>
        <span className="block">{t("settings.startTimeInfo")}</span>
        <code dir="ltr" className="block mt-1.5 font-mono text-[11px] select-all" data-testid="settings-start-steps">
          {/* A line breaks between steps, never inside one. */}
          {steps.map(({ step, ms }, i) => <Fragment key={step}>{i > 0 && " · "}<span className="whitespace-nowrap">{`${step} ${ms}`}</span></Fragment>)}
        </code>
      </>}
      testId="settings-about-start"
    />
  );
}
