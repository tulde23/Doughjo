import type { Account } from "../types";

interface Props {
  accounts: Account[];
  selected: string | null;
  onSelect: (accountIdKey: string) => void;
}

/** Dropdown of the user's E*TRADE accounts, keyed by accountIdKey. */
export function AccountPicker({ accounts, selected, onSelect }: Props) {
  return (
    <label className="picker">
      <span className="picker-label">Account</span>
      <select
        value={selected ?? ""}
        onChange={(e) => onSelect(e.target.value)}
        disabled={accounts.length === 0}
      >
        {accounts.length === 0 && <option value="">No accounts</option>}
        {accounts.map((a) => (
          <option key={a.accountIdKey} value={a.accountIdKey}>
            {a.accountName?.trim() || a.accountType || a.accountId}
            {a.accountId ? ` · ${a.accountId}` : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
