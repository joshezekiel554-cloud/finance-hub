import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "../ui/button";

// Shape of InvoicingTodayRow["splitShipment"] (server: routes/invoicing.ts).
export type SplitShipmentInfo = {
  parentDocNumber: string;
  docNumber: string;
  parentInvoice: {
    id: string;
    customerName: string | null;
    customerId: string | null;
    totalAmt: number;
    balance: number;
  } | null;
  preview: {
    parentDocNumber: string;
    docNumber: string;
    lines: Array<{
      sku: string;
      qty: number;
      unitPrice: number | null;
      priceSource: "shopify_order" | "parent_invoice" | "missing";
      itemName: string | null;
    }>;
    total: number;
    missingPrice: string[];
  } | null;
};

const money = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD" });

// Banner for every split-shipment row; when the "-N" invoice doesn't exist
// yet it also shows the priced lines and a one-click Create invoice.
export function SplitShipmentPanel({ gmailId, split }: { gmailId: string; split: SplitShipmentInfo }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: async () => {
      setError(null);
      const res = await fetch("/api/invoicing/split-invoice", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gmailId }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: unknown };
      if (!res.ok) {
        const detail = body.detail ? ` — ${JSON.stringify(body.detail).slice(0, 300)}` : "";
        throw new Error((body.error ?? `HTTP ${res.status}`) + detail);
      }
      return body;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["invoicing", "today"] }),
    onError: (err: Error) => setError(err.message),
  });

  const parent = split.parentInvoice;
  const preview = split.preview;

  return (
    <div className="space-y-2 rounded-md border border-accent-warning/40 bg-accent-warning/5 px-3 py-2 text-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-accent-warning">
        Split shipment of order {split.parentDocNumber}
      </div>
      <p className="text-xs text-secondary">
        The warehouse shipped held items separately, so they're billed on their own
        invoice <span className="font-medium text-primary">{split.docNumber}</span>.
        {parent ? (
          <>
            {" "}
            Original invoice {split.parentDocNumber}
            {parent.customerName ? ` (${parent.customerName})` : ""}: {money(parent.totalAmt)},{" "}
            {parent.balance > 0 ? `${money(parent.balance)} open` : "paid"}.
          </>
        ) : (
          <> No QuickBooks invoice {split.parentDocNumber} found to copy the customer from.</>
        )}
      </p>

      {preview && (
        <>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-secondary">
                <th className="py-1 font-medium">SKU</th>
                <th className="py-1 text-right font-medium">Qty</th>
                <th className="py-1 text-right font-medium">Unit</th>
                <th className="py-1 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              {preview.lines.map((l) => (
                <tr key={l.sku} className="border-t border-default">
                  <td className="py-1">
                    <span className="font-mono">{l.sku}</span>
                    {l.itemName ? <span className="ml-2 text-secondary">{l.itemName}</span> : null}
                  </td>
                  <td className="py-1 text-right">{l.qty}</td>
                  <td className="py-1 text-right">
                    {l.unitPrice === null ? (
                      <span className="text-accent-danger">no price</span>
                    ) : (
                      <span title={l.priceSource === "parent_invoice" ? "From the original invoice" : "From the Shopify order"}>
                        {money(l.unitPrice)}
                      </span>
                    )}
                  </td>
                  <td className="py-1 text-right">
                    {l.unitPrice === null ? "—" : money(l.unitPrice * l.qty)}
                  </td>
                </tr>
              ))}
              <tr className="border-t border-default font-medium">
                <td className="py-1" colSpan={3}>
                  Total (before tax)
                </td>
                <td className="py-1 text-right">{money(preview.total)}</td>
              </tr>
            </tbody>
          </table>
          {preview.missingPrice.length > 0 ? (
            <p className="text-xs text-accent-danger">
              No price for {preview.missingPrice.join(", ")}. Create this invoice by hand in QuickBooks.
            </p>
          ) : (
            <div className="flex items-center justify-end gap-2">
              <span className="text-xs text-secondary">
                Same customer + terms as {split.parentDocNumber}, dated the ship date. You review and send it next.
              </span>
              <Button
                size="sm"
                disabled={!parent || create.isPending}
                loading={create.isPending}
                onClick={() => create.mutate()}
              >
                Create invoice {split.docNumber}
              </Button>
            </div>
          )}
          {error && <p className="text-xs text-accent-danger">{error}</p>}
        </>
      )}
    </div>
  );
}
