import axios from "axios";

const API_BASE = process.env.REACT_APP_API_BASE?.trim() || "";
const MAX_BATCH = 50;

export interface BasketStorePrice {
	productId: string;
	shopType: number;
	price: number | null;
	observedAt: string | null;
	status: "available" | "missing_price" | "stale_price" | "ambiguous_product" | "unverified_unit_price";
}

export interface BasketProductPrices {
	source: BasketStorePrice | null;
	match: BasketStorePrice | null;
	matchStatus: "same_product" | "no_verified_match" | "missing_product";
}

export async function fetchBasketPrices(
	productIds: string[],
): Promise<Record<string, BasketProductPrices>> {
	const ids = Array.from(new Set(productIds.filter(Boolean)));
	const batches: string[][] = [];
	for (let index = 0; index < ids.length; index += MAX_BATCH) {
		batches.push(ids.slice(index, index + MAX_BATCH));
	}

	const responses = await Promise.all(
		batches.map((sourceProductIds) =>
			axios.post<{ results: Record<string, BasketProductPrices> }>(
				`${API_BASE}/api/compare-cached/by-products`,
				{ sourceProductIds, forBasket: true },
			),
		),
	);

	return Object.assign({}, ...responses.map(({ data }) => data.results));
}
