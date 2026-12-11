import { useEffect, useState } from "react";
import { fetchBasketPrices, type BasketProductPrices } from "../api/basketPrices";
import { fetchLastUpdated, type LastUpdated } from "../api/products";
import { fetchUpcomingByProducts, type UpcomingSpecial } from "../api/upcoming";

interface QuoteResult {
	key: string;
	current: Record<string, BasketProductPrices> | null;
	upcoming: Record<string, UpcomingSpecial | null>;
	error: "current" | "upcoming" | null;
	checkingUpcoming: boolean;
}

export function useBasketQuotes(productIds: readonly string[]) {
	const key = Array.from(new Set(productIds)).sort().join(",");
	const [generation, setGeneration] = useState(0);
	const [result, setResult] = useState<QuoteResult | null>(null);
	const [lastUpdated, setLastUpdated] = useState<LastUpdated | null>(null);
	const hasSelection = Boolean(key);
	const requestKey = `${generation}:${key}`;

	useEffect(() => {
		if (!hasSelection) return;
		let active = true;
		void fetchLastUpdated().then((result) => {
			if (active) setLastUpdated(result);
		}).catch(() => {
			// Store-level timestamps are optional. Individual quote times are used for the estimate.
		});
		return () => { active = false; };
	}, [hasSelection, generation]);

	useEffect(() => {
		if (!key) {
			setResult(null);
			return;
		}
		let active = true;
		async function load() {
			const ids = key.split(",");
			let current: Record<string, BasketProductPrices>;
			try {
				current = await fetchBasketPrices(ids);
				if (ids.some((id) => !current[id] || !("matchStatus" in current[id]))) {
					throw new Error("Basket quote response is unavailable");
				}
			} catch {
				if (active) setResult({ key: requestKey, current: null, upcoming: {}, error: "current", checkingUpcoming: false });
				return;
			}
			if (!active) return;

			const matchedIds = ids.flatMap((id) => {
				const row = current[id];
				return row.matchStatus === "same_product" && row.match ? [row.match.productId] : [];
			});
			setResult({ key: requestKey, current, upcoming: {}, error: null, checkingUpcoming: true });
			try {
				const upcoming = await fetchUpcomingByProducts([...ids, ...matchedIds], true);
				if (active) setResult({ key: requestKey, current, upcoming, error: null, checkingUpcoming: false });
			} catch {
				if (active) setResult({ key: requestKey, current, upcoming: {}, error: "upcoming", checkingUpcoming: false });
			}
		}

		// Coalesce quick checkbox changes while keeping quantity edits independent of quote requests.
		const timer = window.setTimeout(() => void load(), 150);
		return () => {
			active = false;
			window.clearTimeout(timer);
		};
	}, [key, requestKey]);

	const quote = result?.key === requestKey ? result : null;
	return {
		quote,
		lastUpdated,
		isLoading: hasSelection && !quote,
		retry: () => setGeneration((previous) => previous + 1),
	};
}
