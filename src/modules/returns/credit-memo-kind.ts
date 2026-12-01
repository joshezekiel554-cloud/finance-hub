// Per-return-type credit memo conventions, shared by the two CM paths
// (buildAndPushCreditMemo and POST /returns/:id/process-return) so they can't
// drift. PURE.
//
//   DocNumber
//     damage:        rmaNumber as-is (DC##### from the shared counter)
//     discount:      rmaNumber as-is (CR##### from the SAME counter)
//     seasonal / non_seasonal: `${rmaNumber}CR` (Extensiv tx + "CR")
//   CustomerMemo default
//     damage "damaged items" · discount "discount" · seasonal "seasonal
//     returns" · non_seasonal "returns"
//   Lines
//     discount: every goods line posts to the configured Discount item
//     (app setting rma_discount_item_id) so QBO reports discounts as their own
//     figure instead of reducing product sales. The original product name/SKU
//     stays in the line description. Fee lines (shipping/restocking) keep
//     their own items.

import type { RmaReturnType } from "../../db/schema/returns.js";

export function creditMemoDocNumber(returnType: RmaReturnType, rmaNumber: string | null): string | undefined {
  if (!rmaNumber) return undefined;
  if (returnType === "damage" || returnType === "discount") return rmaNumber;
  return `${rmaNumber}CR`;
}

export function defaultCustomerMemo(returnType: RmaReturnType): string {
  switch (returnType) {
    case "damage":
      return "damaged items";
    case "discount":
      return "discount";
    case "seasonal":
      return "seasonal returns";
    default:
      return "returns";
  }
}

/**
 * The QBO item a credit memo's goods lines should be re-pointed at, or null
 * to credit the original product items (like damage).
 *
 * Operator decision 2026-12-01: discount credits work "like damage for now"
 * — when rma_discount_item_id is EMPTY they credit the product items. Setting
 * the item later in Settings → Returns switches discounts to post to that
 * item (their own figure in QBO) with no code change.
 */
export function discountItemFor(
  returnType: RmaReturnType,
  configuredItemId: string | null | undefined,
): string | null {
  if (returnType !== "discount") return null;
  const id = (configuredItemId ?? "").trim();
  return id === "" ? null : id;
}

/**
 * True for the "a required QBO item isn't configured" guards (Discount item,
 * shipping/restocking fee items). These fire before anything is sent to QBO,
 * so routes report them as a readable 409 instead of a 500.
 */
export function isCreditMemoConfigError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.startsWith("Discount credit memo: no QBO Discount item") ||
    /^RMA (shipping|restocking)-fee deduction requested but rma_\w+_fee_item_id is not configured/.test(err.message)
  );
}

export function assertDiscountItemConfigured(itemId: string | null | undefined): asserts itemId is string {
  if (!itemId || !itemId.trim()) {
    throw new Error(
      "Discount credit memo: no QBO Discount item is configured (rma_discount_item_id). " +
        "Create a Service item in QBO (e.g. \"Discount Given\") and choose it in /settings → Returns before issuing discount credits.",
    );
  }
}

type QboLine = {
  DetailType: string;
  Amount: number;
  Description?: string;
  SalesItemLineDetail: { ItemRef: { value: string }; Qty?: number; UnitPrice?: number; TaxCodeRef?: { value: string } };
};

/**
 * Discount CMs let the operator type the line's credit TOTAL. QBO derives
 * Amount from Qty × UnitPrice, so turn the typed total into a unit price
 * (4dp, QBO's precision). Returns null for an unusable qty/total.
 */
export function unitPriceForTotal(total: string, qty: string): string | null {
  const t = Number(total);
  const q = Number(qty);
  if (total.trim() === "" || !Number.isFinite(t) || t < 0 || !Number.isFinite(q) || q <= 0) return null;
  return String(Math.round((t / q) * 10000) / 10000);
}

/**
 * Discount CMs: re-point each goods line (isFee[i] false) at the Discount
 * item, keeping Qty/UnitPrice/Amount/tax and the product description.
 */
export function pointLinesAtDiscountItem<T extends QboLine>(
  lines: readonly T[],
  discountItemId: string,
  isFee: (index: number) => boolean = () => false,
): T[] {
  return lines.map((l, i) =>
    isFee(i)
      ? l
      : {
          ...l,
          Description: l.Description?.trim() ? `Discount — ${l.Description.trim()}` : "Discount",
          SalesItemLineDetail: { ...l.SalesItemLineDetail, ItemRef: { value: discountItemId } },
        },
  );
}
