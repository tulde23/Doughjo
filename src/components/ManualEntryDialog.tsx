import { useState } from "react";
import type { Side, Transaction } from "../types";

interface Props {
  onClose: () => void;
  onSubmit: (txn: Transaction) => Promise<void> | void;
  /** When provided, the dialog is in edit mode (prefilled). */
  initial?: Transaction;
  /** When provided (edit mode), shows a Delete button. */
  onDelete?: () => Promise<void> | void;
}

function msToIso(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * Manual single-transaction entry / editor. Mirrors the CSV import path (same
 * content dedup on the backend). The date is OPTIONAL — leave it blank and the
 * row stays undated (and visible regardless of the date filter). Amount is
 * auto-computed from quantity/price/fee when left blank.
 */
export function ManualEntryDialog({ onClose, onSubmit, initial, onDelete }: Props) {
  const editing = !!initial;
  const [date, setDate] = useState(initial ? msToIso(initial.dateMs) : "");
  const [side, setSide] = useState<Side>(initial?.side ?? "buy");
  const [symbol, setSymbol] = useState(initial?.symbol ?? "");
  const [quantity, setQuantity] = useState(initial ? String(initial.quantity) : "");
  const [price, setPrice] = useState(initial ? String(initial.price) : "");
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [fee, setFee] = useState(initial ? String(initial.fee) : "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    const sym = symbol.trim().toUpperCase();
    const qty = Math.abs(parseFloat(quantity) || 0);
    const px = parseFloat(price) || 0;
    const fees = Math.abs(parseFloat(fee) || 0);
    if (!sym) {
      setError("Symbol is required.");
      return;
    }
    if (qty <= 0 && side !== "other") {
      setError("Enter a quantity.");
      return;
    }
    // Auto-compute amount (signed cash flow) when left blank.
    let amt = amount.trim() === "" ? NaN : parseFloat(amount);
    if (!Number.isFinite(amt)) {
      const gross = qty * px;
      amt = side === "buy" ? -(gross + fees) : side === "sell" ? gross - fees : 0;
    }
    const dateMs = date ? new Date(`${date}T00:00:00`).getTime() : 0;
    const type = side === "buy" ? "Bought" : side === "sell" ? "Sold" : description.trim() || "Other";

    const txn: Transaction = {
      transactionId: "",
      dateMs: Number.isFinite(dateMs) ? dateMs : 0,
      transactionType: type,
      description: description.trim(),
      symbol: sym,
      securityType: "",
      side,
      quantity: qty,
      price: px,
      amount: amt,
      fee: fees,
    };
    setBusy(true);
    try {
      await onSubmit(txn);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!onDelete) return;
    setBusy(true);
    try {
      await onDelete();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{editing ? "Edit transaction" : "Add transaction"}</h2>
          <button className="btn-icon" onClick={onClose} title="Close">
            ✕
          </button>
        </div>

        <div className="form-grid">
          <label className="field">
            <span>Date (optional)</span>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="field">
            <span>Action</span>
            <select value={side} onChange={(e) => setSide(e.target.value as Side)}>
              <option value="buy">Buy</option>
              <option value="sell">Sell</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="field">
            <span>Symbol</span>
            <input type="text" value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="AAPL" />
          </label>
          <label className="field">
            <span>Quantity</span>
            <input type="number" step="any" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          </label>
          <label className="field">
            <span>Price</span>
            <input type="number" step="any" value={price} onChange={(e) => setPrice(e.target.value)} />
          </label>
          <label className="field">
            <span>Amount (optional)</span>
            <input
              type="number"
              step="any"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="auto"
            />
          </label>
          <label className="field">
            <span>Fee (optional)</span>
            <input type="number" step="any" value={fee} onChange={(e) => setFee(e.target.value)} />
          </label>
          <label className="field field-wide">
            <span>Description (optional)</span>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </div>

        {error && <div className="connect-error">{error}</div>}

        <div className="connect-actions" style={{ marginTop: 14 }}>
          {editing && onDelete && (
            <button className="btn-danger" onClick={remove} disabled={busy}>
              Delete
            </button>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn-primary" onClick={submit} disabled={busy}>
            {busy ? "Saving…" : editing ? "Save" : "Add"}
          </button>
        </div>
      </div>
    </div>
  );
}
