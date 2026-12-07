import { Tooltip } from "./Tooltip";

/** A column header carrying a hover tooltip that explains the column. */
export function Th({ label, tip, num }: { label: string; tip: string; num?: boolean }) {
  return (
    <th className={num ? "num" : undefined}>
      <Tooltip title={label} content={tip} side="bottom">
        <span className="th-help">{label}</span>
      </Tooltip>
    </th>
  );
}

/** One labelled figure in a summary stat bar. `sign` drives green/red coloring. */
export function Stat({
  label,
  value,
  sign,
  primary,
}: {
  label: string;
  value: string;
  sign: number;
  primary?: boolean;
}) {
  return (
    <div className={`stat ${primary ? "stat-primary" : ""}`}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${sign < 0 ? "neg" : "pos"}`}>{value}</span>
    </div>
  );
}
