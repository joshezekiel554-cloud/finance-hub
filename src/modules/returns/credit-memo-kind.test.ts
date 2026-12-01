import { describe, expect, it } from "vitest";
import {
  assertDiscountItemConfigured,
  creditMemoDocNumber,
  defaultCustomerMemo,
  discountItemFor,
  isCreditMemoConfigError,
  pointLinesAtDiscountItem,
  unitPriceForTotal,
} from "./credit-memo-kind.js";
import { creditMemoPrefix, isCreditOnlyReturnType } from "../../db/schema/returns.js";
import { validateTransition } from "./rma-state.js";

const line = (item: string, desc: string, amount: number) => ({
  DetailType: "SalesItemLineDetail",
  Amount: amount,
  Description: desc,
  SalesItemLineDetail: { ItemRef: { value: item }, Qty: 1, UnitPrice: amount, TaxCodeRef: { value: "NON" } },
});

describe("discount credit memo (CR#####)", () => {
  it("is credit-only like damage, numbered CR from the shared counter", () => {
    expect(isCreditOnlyReturnType("discount")).toBe(true);
    expect(isCreditOnlyReturnType("damage")).toBe(true);
    expect(isCreditOnlyReturnType("seasonal")).toBe(false);
    expect(creditMemoPrefix("discount")).toBe("CR");
    expect(creditMemoPrefix("damage")).toBe("DC");
  });

  it("DocNumber: credit-only types use the allocated number as-is; returns append CR", () => {
    expect(creditMemoDocNumber("discount", "CR38878")).toBe("CR38878");
    expect(creditMemoDocNumber("damage", "DC38878")).toBe("DC38878");
    expect(creditMemoDocNumber("seasonal", "18743")).toBe("18743CR");
    expect(creditMemoDocNumber("discount", null)).toBeUndefined();
  });

  it("memo says discount, not damaged items", () => {
    expect(defaultCustomerMemo("discount")).toBe("discount");
    expect(defaultCustomerMemo("damage")).toBe("damaged items");
    expect(defaultCustomerMemo("non_seasonal")).toBe("returns");
  });

  it("goods lines post to the Discount item; fee lines keep their own item; amounts untouched", () => {
    const out = pointLinesAtDiscountItem(
      [line("101", "MUG-GOLD-01 Gold mug", 40), line("2375", "Return shipping", -5)],
      "9001",
      (i) => i === 1,
    );
    expect(out[0]!.SalesItemLineDetail.ItemRef.value).toBe("9001");
    expect(out[0]!.Description).toBe("Discount — MUG-GOLD-01 Gold mug");
    expect(out[0]!.Amount).toBe(40);
    expect(out[0]!.SalesItemLineDetail.UnitPrice).toBe(40);
    expect(out[1]!.SalesItemLineDetail.ItemRef.value).toBe("2375");
  });

  it("typing a line total sets the unit price so the CM credits exactly that (alice: $25 on qty 4)", () => {
    expect(unitPriceForTotal("25", "4")).toBe("6.25");
    expect(Math.round(4 * Number(unitPriceForTotal("25", "4")) * 100) / 100).toBe(25);
    expect(unitPriceForTotal("10", "3")).toBe("3.3333");
    expect(unitPriceForTotal("", "4")).toBeNull();
    expect(unitPriceForTotal("25", "0")).toBeNull();
    expect(unitPriceForTotal("-5", "1")).toBeNull();
  });

  it("missing-item guards are recognised as config errors (409, not 500)", () => {
    let caught: unknown;
    try {
      assertDiscountItemConfigured("");
    } catch (e) {
      caught = e;
    }
    expect(isCreditMemoConfigError(caught)).toBe(true);
    expect(
      isCreditMemoConfigError(
        new Error("RMA shipping-fee deduction requested but rma_shipping_fee_item_id is not configured. Create …"),
      ),
    ).toBe(true);
    expect(isCreditMemoConfigError(new Error("QBO 500"))).toBe(false);
    expect(isCreditMemoConfigError("nope")).toBe(false);
  });

  it("discount item is optional: empty = credit product items like damage; set = re-point", () => {
    expect(discountItemFor("discount", "")).toBeNull();
    expect(discountItemFor("discount", "   ")).toBeNull();
    expect(discountItemFor("discount", null)).toBeNull();
    expect(discountItemFor("discount", "9001")).toBe("9001");
    expect(discountItemFor("damage", "9001")).toBeNull();
    expect(discountItemFor("seasonal", "9001")).toBeNull();
  });

  it("refuses to send with no Discount item configured", () => {
    expect(() => assertDiscountItemConfigured("")).toThrow(/Discount item/);
    expect(() => assertDiscountItemConfigured("  ")).toThrow();
    expect(() => assertDiscountItemConfigured("9001")).not.toThrow();
  });

  it("state machine: discount issues a CM straight from approved, no warehouse export", () => {
    expect(validateTransition({ currentStatus: "approved", returnType: "discount", action: "issue_credit_memo" }).ok).toBe(true);
    expect(validateTransition({ currentStatus: "approved", returnType: "discount", action: "generate_warehouse_export" }).ok).toBe(false);
    expect(validateTransition({ currentStatus: "approved", returnType: "discount", action: "mark_replacement_sent" }).ok).toBe(false);
  });
});
