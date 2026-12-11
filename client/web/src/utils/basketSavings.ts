import type { BasketProductPrices, BasketStorePrice } from "../api/basketPrices";
import type { UpcomingSpecial } from "../api/upcoming";

const SHOPS = [0, 1] as const;
const DAY_MS = 86_400_000;
const WEDNESDAY = 3;
const dollars = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sydneyDate = new Intl.DateTimeFormat("en-AU", {
	timeZone: "Australia/Sydney",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

export type BasketShop = (typeof SHOPS)[number];

export function formatBasketCents(cents: number): string {
	return `A$${dollars.format(Math.abs(cents) / 100)}`;
}

export interface BasketSelection {
	productId: string;
	name: string;
	quantity: number;
}

interface BasketEstimateInput {
	selections: readonly BasketSelection[];
	currentByProduct: Readonly<Record<string, BasketProductPrices | undefined>>;
	upcomingByProduct: Readonly<Record<string, UpcomingSpecial | null | undefined>>;
	baselineShop?: BasketShop;
	allowSplitStores?: boolean;
	asOf?: Date;
}

type CurrentStatus =
	| BasketStorePrice["status"]
	| "missing_product"
	| "no_verified_match"
	| "invalid_quote";
interface Price {
	productId: string;
	shop: BasketShop;
	unitCents: number;
	subtotalCents: number;
	observedAt: string;
	validFrom?: string;
	validTo?: string;
}

interface UpcomingPrice extends Price {
	validFrom: string;
	validTo: string;
}

interface ShopPrices {
	current: Price | null;
	currentStatus: CurrentStatus;
	upcoming: UpcomingPrice | null;
}

interface BasketLine {
	selection: BasketSelection;
	shops: Record<BasketShop, ShopPrices>;
	baseline: Price;
}

interface PricedLine {
	line: BasketLine;
	price: Price;
}

export interface BasketLineCoverage extends BasketSelection {
	excludedReason: "invalid_quantity" | "missing_baseline" | null;
	shops: Record<BasketShop, {
		current: CurrentStatus;
		currentQuote: { unitCents: number; observedAt: string } | null;
		upcoming: {
			offerProductId: string;
			unitCents: number;
			observedAt: string;
			validFrom: string;
			validTo: string;
		} | null;
	}>;
}

export interface BasketPurchase extends BasketSelection {
	offerProductId: string;
	unitCents: number;
	subtotalCents: number;
	savingsCents: number;
	observedAt: string;
	validFrom?: string;
	validTo?: string;
}

interface BasketPurchaseGroup {
	shop: BasketShop;
	when: "this_week" | "next_week";
	purchases: BasketPurchase[];
}

export interface BasketPlan {
	subtotalCents: number;
	savingsCents: number;
	difference: "saves" | "same_price" | "costs_more";
	storeCount: number;
	groups: BasketPurchaseGroup[];
}

export interface BasketEstimate {
	baselineShop: BasketShop;
	allowSplitStores: boolean;
	selectedLineCount: number;
	comparableLineCount: number;
	lines: BasketLineCoverage[];
	baseline: BasketPlan | null;
	buyThisWeek: BasketPlan | null;
	waitForSpecials: BasketPlan | null;
	additionalWaitSavingsCents: number | null;
	singleStoreComparison: {
		comparableLineCount: number;
		byShop: Record<BasketShop, BasketPlan | null>;
	};
}

function calendarDay(value: string | undefined): number {
	if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
	const ms = Date.parse(value);
	return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN;
}

function sydneyDay(date: Date): number {
	if (!Number.isFinite(date.getTime())) return NaN;
	const parts = sydneyDate.formatToParts(date);
	const year = parts.find(({ type }) => type === "year")?.value;
	const month = parts.find(({ type }) => type === "month")?.value;
	const day = parts.find(({ type }) => type === "day")?.value;
	return calendarDay(`${year}-${month}-${day}`);
}

function cents(amount: number | null): number | null {
	// Shift the decimal text before rounding so a unit price such as 1.005 rounds to 101 cents.
	const parts = /^(\d+)(?:\.(\d+))?$/.exec(String(amount));
	if (!parts) return null;
	const fraction = (parts[2] ?? "").padEnd(3, "0");
	const rounded = Number(parts[1]) * 100 + Number(fraction.slice(0, 2)) + Number(fraction[2] >= "5");
	return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : null;
}

function quoteAmount(price: number | null, quantity: number) {
	const unitCents = cents(price);
	if (unitCents === null) return null;
	const subtotalCents = unitCents * quantity;
	return Number.isSafeInteger(subtotalCents) ? { unitCents, subtotalCents } : null;
}

function shopPrices(
	shop: BasketShop,
	quote: BasketStorePrice | undefined,
	offer: UpcomingSpecial | null | undefined,
	missing: CurrentStatus,
	quantity: number,
	now: number,
	weekStart: number,
): ShopPrices {
	if (!quote) return { current: null, currentStatus: missing, upcoming: null };

	let currentStatus: CurrentStatus = quote.status;
	let current: Price | null = null;
	if (quote.status === "available") {
		const observedAt = quote.observedAt;
		const observed = new Date(observedAt ?? "");
		const observedDay = sydneyDay(observed);
		const amount = quoteAmount(quote.price, quantity);
		if (!observedAt || !Number.isFinite(now) || !Number.isFinite(observedDay) || observed.getTime() > now || !amount) {
			currentStatus = "invalid_quote";
		} else if (observedDay < weekStart) {
			currentStatus = "stale_price";
		} else {
			current = { productId: quote.productId, shop, observedAt, ...amount };
		}
	}

	let upcoming: UpcomingPrice | null = null;
	if (offer?.shopType === shop && offer.observedAt) {
		const seenAt = Date.parse(offer.observedAt);
		const from = calendarDay(offer.validFrom);
		const to = calendarDay(offer.validTo);
		const nextWeek = weekStart + 7 * DAY_MS;
		const amount = quoteAmount(offer.price, quantity);
		// Only basket-catalogue responses carry observedAt after server-side SKU and condition checks.
		if (amount && ["each", "ea", "pk", "pack"].includes(offer.priceUnit?.trim().toLowerCase() ?? "") &&
			seenAt <= now && from >= nextWeek && from < nextWeek + 7 * DAY_MS && to >= from) {
			upcoming = {
				productId: quote.productId,
				shop,
				observedAt: offer.observedAt,
				validFrom: offer.validFrom,
				validTo: offer.validTo,
				...amount,
			};
		}
	}

	return { current, currentStatus, upcoming };
}

function makePlan(lines: readonly PricedLine[]): BasketPlan | null {
	if (!lines.length) return null;
	let subtotalCents = 0;
	let savingsCents = 0;
	const stores = new Set<BasketShop>();
	const groupMap = new Map<string, BasketPurchaseGroup>();

	for (const { line: { selection, baseline }, price } of lines) {
		const savings = baseline.subtotalCents - price.subtotalCents;
		subtotalCents += price.subtotalCents;
		savingsCents += savings;
		stores.add(price.shop);

		const when = price.validFrom ? "next_week" : "this_week";
		const key = `${when}:${price.shop}`;
		let group = groupMap.get(key);
		if (!group) {
			group = { shop: price.shop, when, purchases: [] };
			groupMap.set(key, group);
		}
		group.purchases.push({
			...selection,
			offerProductId: price.productId,
			unitCents: price.unitCents,
			subtotalCents: price.subtotalCents,
			savingsCents: savings,
			observedAt: price.observedAt,
			validFrom: price.validFrom,
			validTo: price.validTo,
		});
	}

	if (!Number.isSafeInteger(subtotalCents) || !Number.isSafeInteger(savingsCents)) return null;
	return {
		subtotalCents,
		savingsCents,
		difference: savingsCents > 0 ? "saves" : savingsCents < 0 ? "costs_more" : "same_price",
		storeCount: stores.size,
		groups: Array.from(groupMap.values()).sort((a, b) =>
			Number(a.when === "next_week") - Number(b.when === "next_week") || a.shop - b.shop,
		),
	};
}

export function estimateBasketSavings({
	selections,
	currentByProduct,
	upcomingByProduct,
	baselineShop = 0,
	allowSplitStores = false,
	asOf = new Date(),
}: BasketEstimateInput): BasketEstimate {
	const otherShop = baselineShop === 0 ? 1 : 0;
	const today = sydneyDay(asOf);
	const daysSinceWednesday = (new Date(today).getUTCDay() + 7 - WEDNESDAY) % 7;
	const weekStart = today - daysSinceWednesday * DAY_MS;
	const now = asOf.getTime();
	const selectionsById = new Map(selections.map((selection) => [selection.productId, selection]));
	const lines: BasketLineCoverage[] = [];
	const comparable: BasketLine[] = [];

	for (const selection of Array.from(selectionsById.values())) {
		const quantityValid = Number.isSafeInteger(selection.quantity) && selection.quantity > 0;
		const response = currentByProduct[selection.productId];
		const source = response?.source?.productId === selection.productId ? response.source : undefined;
		const matchedQuote = response?.match;
		const match = source && matchedQuote && response?.matchStatus === "same_product" &&
			matchedQuote.shopType !== source.shopType ? matchedQuote : undefined;

		const pricesAt = (shop: BasketShop): ShopPrices => {
			const quote = source?.shopType === shop ? source : match?.shopType === shop ? match : undefined;
			if (!quantityValid) return { current: null, upcoming: null, currentStatus: "invalid_quote" };
			return shopPrices(
				shop, quote, quote && upcomingByProduct[quote.productId],
				source ? "no_verified_match" : "missing_product",
				selection.quantity, now, weekStart,
			);
		};

		const shops = { 0: pricesAt(0), 1: pricesAt(1) };
		const statusAt = (shop: BasketShop): BasketLineCoverage["shops"][BasketShop] => {
			const { current, currentStatus, upcoming } = shops[shop];
			return {
				current: currentStatus,
				currentQuote: current && {
					unitCents: current.unitCents,
					observedAt: current.observedAt,
				},
				upcoming: upcoming && {
					offerProductId: upcoming.productId,
					unitCents: upcoming.unitCents,
					observedAt: upcoming.observedAt,
					validFrom: upcoming.validFrom,
					validTo: upcoming.validTo,
				},
			};
		};
		const baseline = shops[baselineShop].current;
		const excludedReason = !quantityValid ? "invalid_quantity" : baseline ? null : "missing_baseline";
		lines.push({ ...selection, excludedReason, shops: { 0: statusAt(0), 1: statusAt(1) } });
		if (baseline) comparable.push({ selection, shops, baseline });
	}

	// Keep the headline plans on the baseline-covered sample. Compare single-store alternatives
	// separately on the intersection; a partial store cannot win by omitting items.
	const common = comparable.flatMap((line) => {
		const price = line.shops[otherShop].current;
		return price ? [{ line, price }] : [];
	});
	const baseStorePlan = makePlan(common.map(({ line }) => ({ line, price: line.baseline })));
	const otherStorePlan = makePlan(common);
	const byShop: Record<BasketShop, BasketPlan | null> = { 0: null, 1: null };
	if (baseStorePlan && otherStorePlan) {
		byShop[baselineShop] = baseStorePlan;
		byShop[otherShop] = otherStorePlan;
	}

	const baselineLines = comparable.map((line) => ({ line, price: line.baseline }));
	const baseline = makePlan(baselineLines);
	const fullOtherStoreWins = common.length === comparable.length && (otherStorePlan?.savingsCents ?? 0) > 0;
	let weekLines = fullOtherStoreWins ? common : baselineLines;
	let buyThisWeek = baseline && (fullOtherStoreWins ? otherStorePlan : baseline);
	if (allowSplitStores && buyThisWeek) {
		const splitLines = baselineLines.map(({ line, price }) => {
			const other = line.shops[otherShop].current;
			return { line, price: other && other.subtotalCents < price.subtotalCents ? other : price };
		});
		const splitPlan = makePlan(splitLines);
		if (splitPlan && splitPlan.subtotalCents < buyThisWeek.subtotalCents) {
			weekLines = splitLines;
			buyThisWeek = splitPlan;
		}
	}

	const waitLines = weekLines.map(({ line, price: current }) => {
		const { shop } = current;
		const { shops } = line;
		const homeOffer = shops[shop].upcoming;
		const otherOffer = allowSplitStores ? shops[shop === 0 ? 1 : 0].upcoming : null;
		const price = [homeOffer, otherOffer].reduce<Price>(
			(best, offer) => offer && offer.subtotalCents < best.subtotalCents ? offer : best,
			current,
		);
		return { line, price };
	});
	const waitForSpecials = buyThisWeek && waitLines.some(({ price }) => price.validFrom)
		? makePlan(waitLines)
		: null;

	return {
		baselineShop,
		allowSplitStores,
		selectedLineCount: lines.length,
		comparableLineCount: comparable.length,
		lines,
		baseline,
		buyThisWeek,
		waitForSpecials,
		additionalWaitSavingsCents: buyThisWeek && waitForSpecials
			? buyThisWeek.subtotalCents - waitForSpecials.subtotalCents
			: null,
		singleStoreComparison: {
			comparableLineCount: common.length,
			byShop,
		},
	};
}
