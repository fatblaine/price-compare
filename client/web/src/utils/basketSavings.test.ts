import type { BasketProductPrices, BasketStorePrice } from "../api/basketPrices";
import type { UpcomingSpecial } from "../api/upcoming";
import { estimateBasketSavings, type BasketPlan, type BasketSelection } from "./basketSavings";

const NOW = new Date("2026-12-11T04:00:00Z");
const CURRENT = "2026-12-10T00:00:00Z";
const NEXT = "2026-12-16";

function select(productId: string, quantity = 1): BasketSelection {
	return { productId, name: productId, quantity };
}

function quote(productId: string, shopType: number, price: number | null, options?: Partial<BasketStorePrice>): BasketStorePrice {
	return { productId, shopType, price, observedAt: CURRENT, status: price === null ? "missing_price" : "available", ...options };
}

function prices(productId: string, coles: number, woolworths: number | null): BasketProductPrices {
	return {
		source: quote(productId, 0, coles),
		match: quote(`${productId}-w`, 1, woolworths),
		matchStatus: "same_product",
	};
}

function special(shopType: number, price: number, options?: Partial<UpcomingSpecial>): UpcomingSpecial {
	return {
		price, shopType,
		validFrom: NEXT, validTo: "2026-12-22",
		priceUnit: "each", wasPrice: 99, saveAmount: 98,
		promoText: null, unitPriceText: null, observedAt: CURRENT,
		...options,
	};
}

function totalFromDetails(plan: BasketPlan) {
	return plan.groups.flatMap(({ purchases }) => purchases).reduce(
		(sum, row) => ({ subtotal: sum.subtotal + row.unitCents * row.quantity, savings: sum.savings + row.savingsCents }),
		{ subtotal: 0, savings: 0 },
	);
}

describe("estimateBasketSavings", () => {
	test("uses the same rows and quantities for all three estimates and separates extra waiting savings", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW, allowSplitStores: true,
			selections: [select("milk", 2), select("bread"), select("pantry")],
			currentByProduct: { milk: prices("milk", 6, 5), bread: prices("bread", 10, 7), pantry: prices("pantry", 26, 28) },
			upcomingByProduct: { "milk-w": special(1, 4), "bread-w": special(1, 6), pantry: special(0, 26) },
		});

		expect(estimate.baseline).toMatchObject({ subtotalCents: 4800, savingsCents: 0, difference: "same_price", storeCount: 1 });
		expect(estimate.buyThisWeek).toMatchObject({ subtotalCents: 4300, savingsCents: 500, storeCount: 2 });
		expect(estimate.waitForSpecials).toMatchObject({ subtotalCents: 4000, savingsCents: 800, storeCount: 2 });
		expect(estimate.additionalWaitSavingsCents).toBe(300);
		expect(estimate.waitForSpecials?.groups.map(({ when, shop }) => [when, shop])).toEqual([["this_week", 0], ["next_week", 1]]);
		expect(estimate.waitForSpecials?.groups[1].purchases[0]).toMatchObject({
			productId: "milk", offerProductId: "milk-w", unitCents: 400, subtotalCents: 800,
			quantity: 2, savingsCents: 400, validFrom: NEXT, observedAt: CURRENT,
		});

		for (const plan of [estimate.baseline!, estimate.buyThisWeek!, estimate.waitForSpecials!]) {
			expect(totalFromDetails(plan)).toEqual({ subtotal: plan.subtotalCents, savings: plan.savingsCents });
			expect(plan.groups.flatMap(({ purchases }) => purchases).map(({ productId, quantity }) => [productId, quantity]).sort())
				.toEqual([["bread", 1], ["milk", 2], ["pantry", 1]]);
		}
	});

	test("compares store subtotals on their intersection without dropping items from a single-store recommendation", () => {
		const data = {
			asOf: NOW,
			selections: [select("milk"), select("pantry")],
			currentByProduct: { milk: prices("milk", 6, 4), pantry: prices("pantry", 8, null) },
			upcomingByProduct: { "milk-w": special(1, 3) },
		};
		const single = estimateBasketSavings(data);
		expect(single.comparableLineCount).toBe(2);
		expect(single.buyThisWeek).toMatchObject({ subtotalCents: 1400, difference: "same_price", storeCount: 1 });
		expect(single.waitForSpecials).toBeNull();
		expect(single.singleStoreComparison.comparableLineCount).toBe(1);
		expect(single.singleStoreComparison.byShop[0]?.subtotalCents).toBe(600);
		expect(single.singleStoreComparison.byShop[1]).toMatchObject({ subtotalCents: 400, savingsCents: 200 });
		const split = estimateBasketSavings({ ...data, allowSplitStores: true });
		expect(split.buyThisWeek?.subtotalCents).toBe(1200);
		expect(split.waitForSpecials?.subtotalCents).toBe(1100);
	});

	test("switches the baseline, reports a signed dearer store subtotal and keeps ties at the habitual store", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW, baselineShop: 1, allowSplitStores: true,
			selections: [select("milk"), select("bread")],
			currentByProduct: { milk: prices("milk", 6, 4), bread: prices("bread", 5, 5) },
			upcomingByProduct: { "milk-w": special(1, 4) },
		});

		expect(estimate.baselineShop).toBe(1);
		expect(estimate.buyThisWeek).toMatchObject({ subtotalCents: 900, difference: "same_price", storeCount: 1 });
		expect(estimate.buyThisWeek?.groups[0].shop).toBe(1);
		expect(estimate.singleStoreComparison.byShop[0]).toMatchObject({ savingsCents: -200, difference: "costs_more" });
		expect(estimate.waitForSpecials).toBeNull();
	});

	test("moves the basket to a single cheaper store only when it can price the whole baseline sample", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW,
			selections: [select("milk"), select("bread")],
			currentByProduct: { milk: prices("milk", 6, 4), bread: prices("bread", 6, 5) },
			upcomingByProduct: { milk: special(0, 1), "bread-w": special(1, 4) },
		});
		expect(estimate.buyThisWeek).toMatchObject({ subtotalCents: 900, storeCount: 1 });
		expect(estimate.waitForSpecials?.groups.map(({ shop }) => shop)).toEqual([1, 1]);
		expect(estimate.waitForSpecials?.subtotalCents).toBe(800);
	});

	test("preserves confirmed catalogue dates when the current baseline is unavailable", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW,
			selections: [select("milk"), select("bread"), select("missing"), select("invalid", 1.5)],
			currentByProduct: {
				milk: { ...prices("milk", 8, 7), source: quote("milk", 0, 8, { status: "unverified_unit_price" }) },
				bread: { ...prices("bread", 5, 4), match: quote("bread-w", 1, 1), matchStatus: "no_verified_match" },
			},
			upcomingByProduct: { milk: special(0, 4), "bread-w": special(1, 1) },
		});

		expect(estimate.selectedLineCount).toBe(4);
		expect(estimate.comparableLineCount).toBe(1);
		expect(estimate.lines[0]).toMatchObject({
			excludedReason: "missing_baseline",
			shops: { 0: { current: "unverified_unit_price", upcoming: { unitCents: 400, validFrom: NEXT } } },
		});
		expect(estimate.lines[1].shops[1]).toEqual({ current: "no_verified_match", currentQuote: null, upcoming: null });
		expect(estimate.lines[2].shops[0].current).toBe("missing_product");
		expect(estimate.lines[3].excludedReason).toBe("invalid_quantity");
		expect(estimate.waitForSpecials).toBeNull();
	});

	test("rechecks the Sydney week after midnight and rejects promotions outside the next week", () => {
		const now = new Date("2026-12-08T13:15:00Z");
		const data = {
			asOf: now, allowSplitStores: true,
			selections: [select("milk"), select("bread")],
			currentByProduct: {
				milk: { ...prices("milk", 8, 7), source: quote("milk", 0, 8, { observedAt: "2026-12-08T12:30:00Z" }) },
				bread: {
					...prices("bread", 5, 6), source: quote("bread", 0, 5, { observedAt: "2026-12-08T13:05:00Z" }),
					match: quote("bread-w", 1, 6, { observedAt: "2026-12-08T12:30:00Z" }),
				},
			},
			upcomingByProduct: {
				bread: special(0, 1, { validFrom: "2026-12-09", observedAt: "2026-12-07T01:00:00Z" }),
				"bread-w": special(1, 2, { validFrom: "2026-12-23", validTo: "2026-12-29", observedAt: "2026-12-07T01:00:00Z" }),
			},
		};

		const estimate = estimateBasketSavings(data);
		expect(estimate.lines[0].shops[0].current).toBe("stale_price");
		expect(estimate.lines[1].shops[1].current).toBe("stale_price");
		expect(estimate.baseline?.subtotalCents).toBe(500);
		expect(estimate.waitForSpecials).toBeNull();
	});

	test("uses a verified future offer independently of the same shop's stale current price", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW, allowSplitStores: true, selections: [select("milk")],
			currentByProduct: {
				milk: { ...prices("milk", 6, 2), match: quote("milk-w", 1, 2, { observedAt: "2026-12-07T00:00:00Z" }) },
			},
			upcomingByProduct: { "milk-w": special(1, 4) },
		});
		expect(estimate.lines[0].shops[1].current).toBe("stale_price");
		expect(estimate.buyThisWeek?.subtotalCents).toBe(600);
		expect(estimate.waitForSpecials?.subtotalCents).toBe(400);
	});

	test.each([
		{ priceUnit: "kg" },
		{ priceUnit: "multibuy" },
		{ priceUnit: null },
		{ observedAt: null, promoText: "Member price" },
		{ observedAt: "2026-12-12T00:00:00Z" },
		{ shopType: 1 },
		{ validFrom: "2026-12-16", validTo: "2026-12-15" },
	])("rejects an ineligible catalogue response %j", (options) => {
		const estimate = estimateBasketSavings({
			asOf: NOW, selections: [select("milk")], currentByProduct: { milk: prices("milk", 6, 4) },
			upcomingByProduct: { milk: special(0, 1, options) },
		});
		expect(estimate.lines[0].shops[0].upcoming).toBeNull();
		expect(estimate.waitForSpecials).toBeNull();
	});

	test("rounds unit prices once and uses the last selection for a repeated ID", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW, selections: [select("milk", 1), select("milk", 3)],
			currentByProduct: { milk: prices("milk", 1.005, 1.005) }, upcomingByProduct: {},
		});
		expect(estimate.selectedLineCount).toBe(1);
		expect(estimate.baseline?.subtotalCents).toBe(303);
		expect(estimate.baseline?.groups[0].purchases[0].unitCents).toBe(101);
	});

	test("does not split the shopping when one store has the same cheapest basket total", () => {
		const estimate = estimateBasketSavings({
			asOf: NOW, allowSplitStores: true,
			selections: [select("milk"), select("bread")],
			currentByProduct: { milk: prices("milk", 4, 4), bread: prices("bread", 5, 4) },
			upcomingByProduct: {},
		});

		expect(estimate.buyThisWeek).toMatchObject({ subtotalCents: 800, storeCount: 1, groups: [{ shop: 1 }] });
		expect(estimate.lines[0].shops[0].currentQuote).toEqual({ unitCents: 400, observedAt: CURRENT });
	});

	test("returns no estimate for an empty selection or when the chosen baseline has no valid quote", () => {
		const data = { asOf: NOW, currentByProduct: { milk: prices("milk", 6, null) }, upcomingByProduct: {} };
		expect(estimateBasketSavings({ ...data, selections: [] }).baseline).toBeNull();
		const missing = estimateBasketSavings({ ...data, selections: [select("milk")], baselineShop: 1 });
		expect(missing).toMatchObject({ comparableLineCount: 0, baseline: null, buyThisWeek: null, waitForSpecials: null });
	});
});
