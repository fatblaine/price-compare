import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { fetchBasketPrices, type BasketProductPrices } from "./api/basketPrices";
import { addFavorite, fetchFavorites, removeFavorite, updateFavorite } from "./api/favorites";
import { fetchLastUpdated } from "./api/products";
import { fetchUpcomingByProducts, type UpcomingSpecial } from "./api/upcoming";
import MyFavoritesPage from "./MyFavoritesPage";

jest.mock("./api/basketPrices");
jest.mock("./api/favorites");
jest.mock("./api/products");
jest.mock("./api/upcoming");

const mockBasket = jest.mocked(fetchBasketPrices);
const mockFavorites = jest.mocked(fetchFavorites);
const mockUpcoming = jest.mocked(fetchUpcomingByProducts);
const timestamp = "2026-12-10T00:00:00Z";
const favorites = [
	{ id: 1, productId: "milk", productName: "Milk 2 L", isActive: true, createdAt: timestamp },
	{ id: 2, productId: "bread", productName: "Bread", isActive: false, createdAt: timestamp },
];

function prices(id: string, sourcePrice: number, matchPrice: number): BasketProductPrices {
	return {
		source: { productId: id, shopType: 0, price: sourcePrice, observedAt: timestamp, status: "available" },
		match: { productId: `${id}-w`, shopType: 1, price: matchPrice, observedAt: timestamp, status: "available" },
		matchStatus: "same_product",
	};
}

const priceRows = { milk: prices("milk", 6, 4), bread: prices("bread", 5, 8) };

function mount() {
	return render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><MyFavoritesPage /></MemoryRouter>);
}

function summary(label: string) {
	return within(screen.getByRole("region", { name: label }));
}

async function choose(...names: string[]) {
	fireEvent.click(await screen.findByRole("button", { name: "Choose favourites" }));
	for (const name of names) fireEvent.click(screen.getByRole("checkbox", { name }));
}

async function openDetails() {
	fireEvent.click(await screen.findByRole("button", { name: /^Shopping options and details$/ }));
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date("2026-12-11T03:30:00Z"));
	jest.clearAllMocks();
	mockFavorites.mockResolvedValue(favorites);
	mockBasket.mockImplementation(async (ids) => Object.fromEntries(ids.map((id) => [id, priceRows[id as keyof typeof priceRows]])));
	mockUpcoming.mockImplementation(async (_ids, forBasket): Promise<Record<string, UpcomingSpecial | null>> => forBasket ? {
		"milk-w": { shopType: 1, price: 3, observedAt: timestamp, priceUnit: "each", validFrom: "2026-12-16",
			validTo: "2026-12-22", wasPrice: 4, saveAmount: 1, unitPriceText: null, promoText: null },
	} : {});
	jest.mocked(fetchLastUpdated).mockResolvedValue({ lastUpdatedAt: timestamp, shops: { 0: timestamp } });
	jest.mocked(updateFavorite).mockResolvedValue(undefined);
	jest.mocked(removeFavorite).mockResolvedValue(undefined);
	jest.mocked(addFavorite).mockResolvedValue(undefined);
});

afterEach(() => jest.useRealTimers());

test("selects favourites, estimates both plans, updates quantities without refetching and opens item details", async () => {
	mount();
	await choose("Milk 2 L", "Bread");
	await openDetails();
	await screen.findByText(/Usual shop this week: Coles A\$11\.00/);
	expect(mockBasket).toHaveBeenCalledTimes(1);
	expect(mockBasket).toHaveBeenLastCalledWith(["bread", "milk"]);
	expect(mockUpcoming).toHaveBeenCalledWith(["bread", "milk", "bread-w", "milk-w"], true);

	fireEvent.change(screen.getByRole("spinbutton", { name: "Quantity for Milk 2 L" }), { target: { value: "3" } });
	expect(screen.getByText(/Usual shop this week: Coles A\$23\.00/)).toBeInTheDocument();
	expect(summary("Buy this week").getByText("A$20.00")).toBeInTheDocument();
	fireEvent.click(screen.getByRole("switch", { name: "Buy from both shops if cheaper" }));
	expect(summary("Buy this week").getByText("A$17.00")).toBeInTheDocument();
	expect(summary("Wait for specials").getByText("A$14.00")).toBeInTheDocument();
	expect(screen.getByText("Save A$3.00 more than buying this week")).toBeInTheDocument();

	const usual = within(screen.getByRole("group", { name: "Usual shop" }));
	fireEvent.click(usual.getByRole("button", { name: "Woolworths" }));
	expect(screen.getByText(/Usual shop this week: Woolworths A\$20\.00/)).toBeInTheDocument();
	expect(mockBasket).toHaveBeenCalledTimes(1);
	const details = screen.getByRole("region", { name: "Woolworths · Wait for next week" });
	expect(within(details).getByText("3 × A$3.00 each")).toBeInTheDocument();
	expect(within(details).getByText(/Wed 16 Dec to Tue 22 Dec.*Observed/)).toBeInTheDocument();
	expect(updateFavorite).not.toHaveBeenCalled();
	expect(addFavorite).not.toHaveBeenCalled();
	expect(removeFavorite).not.toHaveBeenCalled();
});

test("recovers from a current-price error and keeps verified subtotals if the catalogue fails", async () => {
	mockBasket.mockRejectedValueOnce(new Error("network"));
	mockUpcoming.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("catalogue"));
	mount();
	await choose("Milk 2 L");
	expect(await screen.findByText("Couldn't load basket prices.")).toBeInTheDocument();
	fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByText("Couldn't load next-week offers. This week's prices are available.")).toBeInTheDocument();
	await openDetails();
	expect(summary("Buy this week").getByText("A$4.00")).toBeInTheDocument();
	expect(summary("Wait for specials").getByText("Catalogue prices unavailable")).toBeInTheDocument();
});

test("ignores a late quote after the selection changes", async () => {
	let settle!: (value: Record<string, BasketProductPrices>) => void;
	mockBasket.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
	mount();
	await choose("Milk 2 L");
	await waitFor(() => expect(mockBasket).toHaveBeenCalledWith(["milk"]));
	fireEvent.click(screen.getByRole("checkbox", { name: "Milk 2 L" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "Bread" }));
	await screen.findByText("Lowest verified total A$5.00");
	await act(async () => settle({ milk: priceRows.milk }));
	expect(screen.getByText("Lowest verified total A$5.00")).toBeInTheDocument();
});

test("alerts, delete and undo keep their normal paths while the removed item leaves the estimate", async () => {
	mount();
	await choose("Milk 2 L", "Bread");
	await screen.findByText("Lowest verified total A$11.00");
	fireEvent.click(screen.getByRole("button", { name: "Turn on price alerts for Bread" }));
	await waitFor(() => expect(updateFavorite).toHaveBeenCalledWith("bread", true));
	fireEvent.click(screen.getByRole("button", { name: "Remove Milk 2 L from favourites" }));
	fireEvent.click(await screen.findByRole("button", { name: /^Remove$/ }));
	await screen.findByText("Lowest verified total A$5.00");
	expect(removeFavorite).toHaveBeenCalledWith("milk");
	fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
	await screen.findByText("Lowest verified total A$11.00");
	expect(addFavorite).toHaveBeenCalledWith("milk");
});

test("shows four price columns and separates a line's lowest quote from the recommended basket purchase", async () => {
	mount();
	await choose("Milk 2 L", "Bread");
	const table = await screen.findByRole("table", { name: "Basket prices per item" });
	expect(within(table).getAllByRole("columnheader")).toHaveLength(5);
	for (const label of ["Coles this week", "Woolworths this week", "Coles next week", "Woolworths next week"]) {
		expect(within(table).getByRole("columnheader", { name: label })).toBeInTheDocument();
	}
	const row = within(table).getByRole("row", { name: /Milk 2 L/ });
	const [colesNow, woolworthsNow, colesNext, woolworthsNext] = within(row).getAllByRole("cell");
	await within(woolworthsNext).findByText("A$3.00", { selector: "strong" });
	expect(within(colesNow).getByText("Recommended")).toBeInTheDocument();
	expect(within(colesNow).queryByText("A$6.00", { selector: "strong" })).not.toBeInTheDocument();
	expect(within(woolworthsNow).getByText("A$4.00")).toBeInTheDocument();
	expect(within(colesNext).getByText("No confirmed price")).toBeInTheDocument();
	expect(within(woolworthsNext).queryByText("Recommended")).not.toBeInTheDocument();

	await openDetails();
	fireEvent.click(screen.getByRole("switch", { name: "Buy from both shops if cheaper" }));
	expect(within(woolworthsNext).getByText("Recommended")).toBeInTheDocument();
	expect(within(colesNow).queryByText("Recommended")).not.toBeInTheDocument();
	expect(summary("Wait for specials").getByText("A$8.00")).toBeInTheDocument();
	expect(summary("Wait for specials").getByText("Lowest verified total")).toBeInTheDocument();
	expect(screen.getByRole("list", { name: "Items to wait for" })).toHaveTextContent("Milk 2 L · Woolworths from Wed 16 Dec");
	fireEvent.click(screen.getByRole("button", { name: "Hide shopping options and details" }));
	await waitFor(() => expect(screen.queryByRole("switch")).not.toBeInTheDocument());
	expect(screen.getByText("Lowest verified total A$8.00")).toBeInTheDocument();
	expect(within(woolworthsNext).getByText("Recommended")).toBeInTheDocument();
});

test("shows the A$8.10 fallback as Coles only when the competing prices are unavailable", async () => {
	const stale = prices("milk", 6.25, 12.50);
	stale.match!.status = "stale_price";
	mockBasket.mockResolvedValue({
		milk: stale,
		bread: { ...prices("bread", 1.85, 3.70), match: null, matchStatus: "no_verified_match" },
	});
	mockUpcoming.mockResolvedValue({});

	mount();
	await choose("Milk 2 L", "Bread");
	expect(await screen.findByText("Lowest verified total A$8.10")).toBeInTheDocument();
	expect(screen.queryByRole("group", { name: "Usual shop" })).not.toBeInTheDocument();
	expect(screen.queryByRole("switch", { name: "Buy from both shops if cheaper" })).not.toBeInTheDocument();
	expect(screen.queryByRole("region", { name: "Buy this week" })).not.toBeInTheDocument();
	expect(screen.queryByRole("region", { name: "Wait for specials" })).not.toBeInTheDocument();
	expect(screen.queryByText(/Woolworths has no verified current price/)).not.toBeInTheDocument();
	await openDetails();
	fireEvent.click(screen.getByRole("switch", { name: "Buy from both shops if cheaper" }));
	expect(summary("Buy this week").getByText("Coles")).toBeInTheDocument();
	expect(summary("Buy this week").getByText("Based on verified prices")).toBeInTheDocument();
	expect(summary("Buy this week").queryByText("Same price")).not.toBeInTheDocument();
	expect(screen.getByText("Woolworths has no verified current price for 2 of 2 items in this estimate.")).toBeInTheDocument();
	const table = within(screen.getByRole("table", { name: "Basket prices per item" }));
	expect(table.getByText("Out of date")).toBeInTheDocument();
	expect(table.getByText("No verified match")).toBeInTheDocument();
	expect(table.queryByText("A$6.25", { selector: "strong" })).not.toBeInTheDocument();
});
