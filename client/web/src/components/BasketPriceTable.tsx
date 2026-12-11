import { Box, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from "@mui/material";
import { ShopTypes, shopTypeName } from "../constants/shopTypes";
import { tokens } from "../theme";
import { formatBasketCents, type BasketEstimate, type BasketLineCoverage } from "../utils/basketSavings";
import { formatStartDate } from "../utils/waitAdvice";

const columns = [
	{ shop: ShopTypes.COLES, when: "this_week", label: "Coles this week" },
	{ shop: ShopTypes.WOOLWORTHS, when: "this_week", label: "Woolworths this week" },
	{ shop: ShopTypes.COLES, when: "next_week", label: "Coles next week" },
	{ shop: ShopTypes.WOOLWORTHS, when: "next_week", label: "Woolworths next week" },
] as const;

const observedDate = new Intl.DateTimeFormat("en-AU", {
	timeZone: "Australia/Sydney", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
});

const rowHeading = {
	position: "sticky",
	left: 0,
	zIndex: 1,
	borderRight: { xs: `1px solid ${tokens.line}`, sm: 0 },
	overflowWrap: "anywhere",
} as const;

function unavailableLabel(status: BasketLineCoverage["shops"][0]["current"]): string {
	switch (status) {
		case "stale_price": return "Out of date";
		case "no_verified_match": return "No verified match";
		case "ambiguous_product": return "Product uncertain";
		case "unverified_unit_price": return "Unit price unverified";
		case "invalid_quote": return "Price unverified";
		default: return "Price unavailable";
	}
}

export default function BasketPriceTable({ estimate, catalogueStatus }: {
	estimate: BasketEstimate;
	catalogueStatus: "loading" | "unavailable" | "ready";
}) {
	const recommended = estimate.waitForSpecials ?? estimate.buyThisWeek;
	const chosenColumns = new Map<string, string>();
	for (const group of recommended?.groups ?? []) {
		for (const purchase of group.purchases) {
			chosenColumns.set(purchase.productId, `${group.shop}:${group.when}`);
		}
	}

	return (
		<Box>
			<TableContainer
				role="region"
				aria-label="Scrollable basket price table"
				tabIndex={0}
				sx={{
					maxWidth: "100%", border: `1px solid ${tokens.line}`, borderRadius: "14px",
					"&:focus-visible": { outline: `2px solid ${tokens.brand}`, outlineOffset: 2 },
				}}
			>
				<Table
					size="small"
					aria-label="Basket prices per item"
					sx={{
						width: "100%", minWidth: 650, tableLayout: "fixed", borderCollapse: "separate", borderSpacing: 0,
						"& .MuiTableCell-root": { px: { xs: 1.25, sm: 1.5 }, py: 1.25, verticalAlign: "top", borderColor: tokens.line },
						"& tbody tr:last-child > *": { borderBottom: 0 },
					}}
				>
					<colgroup>
						<Box component="col" sx={{ width: { xs: 136, sm: "27%" } }} />
						{columns.map(({ label }) => <col key={label} />)}
					</colgroup>
					<TableHead>
						<TableRow sx={{ backgroundColor: tokens.ground }}>
							<TableCell scope="col" sx={{ ...rowHeading, bgcolor: tokens.ground, zIndex: 2, fontWeight: 700 }}>Selected item</TableCell>
							{columns.map(({ shop, when, label }) => (
								<TableCell key={label} scope="col" align="right" aria-label={label}>
									<Box component="span" sx={{ display: "block", fontWeight: 700 }}>{shopTypeName(shop)}</Box>
									<Box component="span" sx={{ fontSize: 12, color: tokens.ink2 }}>{when === "this_week" ? "This week" : "Next week"}</Box>
								</TableCell>
							))}
						</TableRow>
					</TableHead>
					<TableBody>
						{estimate.lines.map((line) => {
							const prices = columns.map(({ shop, when }) =>
								when === "this_week" ? line.shops[shop].currentQuote : line.shops[shop].upcoming,
							);
							const amounts = prices.flatMap((price) => price ? [price.unitCents] : []);
							const lowestPrice = Math.min(...amounts);
							const hasLowerPrice = amounts.some((amount) => amount > lowestPrice);

							return (
								<TableRow key={line.productId}>
									<TableCell component="th" scope="row" sx={{ ...rowHeading, bgcolor: tokens.surface }}>
										<Box sx={{ fontWeight: 700, lineHeight: 1.35 }}>{line.name}</Box>
										<Typography variant="caption" component="div" color="text.secondary">
											{line.excludedReason === "invalid_quantity" ? "Enter a whole quantity of 1 or more" : `Qty ${line.quantity}`}
										</Typography>
										{line.excludedReason === "missing_baseline" && (
											<Typography variant="caption" component="div" color="text.secondary">Usual-shop price unavailable</Typography>
										)}
									</TableCell>
									{columns.map(({ shop, when, label }, index) => {
										const price = prices[index];
										const nextWeek = when === "next_week";
										const upcoming = nextWeek ? line.shops[shop].upcoming : null;
										const isRecommended = chosenColumns.get(line.productId) === `${shop}:${when}`;
										const isLowest = hasLowerPrice && price?.unitCents === lowestPrice;
										const missingLabel = nextWeek
											? catalogueStatus === "loading" ? "Checking…" : catalogueStatus === "unavailable" ? "Catalogue unavailable" : "No confirmed price"
											: unavailableLabel(line.shops[shop].current);

										return (
											<TableCell key={label} align="right" sx={{ bgcolor: isRecommended ? tokens.brandTint : undefined }}>
												{price ? (
													<Box component={isLowest ? "strong" : "span"}
														title={`Observed ${observedDate.format(new Date(price.observedAt))} Sydney time`}
														sx={{ fontVariantNumeric: "tabular-nums", color: isLowest ? tokens.save : tokens.ink, fontWeight: isLowest ? 800 : 500 }}>
														{formatBasketCents(price.unitCents)}
													</Box>
												) : <Typography component="span" sx={{ fontSize: 12, color: tokens.ink2 }}>{missingLabel}</Typography>}
												{upcoming && (
													<Typography variant="caption" component="div" color="text.secondary">
														From {formatStartDate(upcoming.validFrom)}
													</Typography>
												)}
												{isRecommended && (
													<Typography variant="caption" component="div" sx={{ color: tokens.brand, fontWeight: 700 }}>
														Recommended
													</Typography>
												)}
											</TableCell>
										);
									})}
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</TableContainer>
			<Typography component="p" variant="caption" color="text.secondary" sx={{ mt: 0.75 }}>
				Prices per item in AUD. Bold marks a lower verified price. Recommended shows where and when to buy.
				<Box component="span" sx={{ display: { xs: "block", sm: "none" } }}>Swipe for more prices.</Box>
			</Typography>
		</Box>
	);
}
