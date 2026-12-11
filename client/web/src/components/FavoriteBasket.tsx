import { useId, useState, type ReactNode } from "react";
import {
	Alert, Box, Button, Checkbox, Collapse, FormControlLabel,
	Stack, Switch, TextField, Typography,
} from "@mui/material";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ShoppingBasketOutlinedIcon from "@mui/icons-material/ShoppingBasketOutlined";
import type { FavoriteItem } from "../api/favorites";
import { ShopTypes, shopTypeName } from "../constants/shopTypes";
import { useBasketQuotes } from "../hooks/useBasketQuotes";
import { DISPLAY_FONT, tokens } from "../theme";
import { estimateBasketSavings, formatBasketCents as money, type BasketPlan, type BasketShop } from "../utils/basketSavings";
import { formatStartDate } from "../utils/waitAdvice";
import BasketPriceTable from "./BasketPriceTable";
import SegmentedControl from "./SegmentedControl";
import StoreLogo from "./StoreLogo";

const shops = [ShopTypes.COLES, ShopTypes.WOOLWORTHS] as const;
const shopOptions = shops.map((shop) => ({ value: shop, label: shopTypeName(shop) }));
const quoteDate = new Intl.DateTimeFormat("en-AU", {
	timeZone: "Australia/Sydney", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
});

const validQuantity = (value: string) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const itemName = (item: FavoriteItem) => item.productName || `Product ${item.productId}`;

function difference(cents: number) {
	if (cents > 0) return `Save ${money(cents)}`;
	if (cents < 0) return `Costs ${money(cents)} more`;
	return "Same price";
}

function shopsIn(plan: BasketPlan): string {
	return Array.from(new Set(plan.groups.map(({ shop }) => shopTypeName(shop)))).join(" + ");
}

function PlanAmount({ label, plan, note, pending = false, best = false, children }: {
	label: string;
	plan: BasketPlan | null;
	note?: string;
	pending?: boolean;
	best?: boolean;
	children?: ReactNode;
}) {
	return (
		<Box component="section" aria-label={label} sx={{ minWidth: 0, display: "grid", gap: 0.5, alignContent: "start", p: 1.5,
			border: `1px solid ${best ? tokens.saveTint : tokens.line}`, borderRadius: "14px", bgcolor: best ? "#F5FBF7" : tokens.surface }}>
			<Typography component="h3" sx={{ fontSize: 13, fontWeight: 700 }}>{label}</Typography>
			<Typography sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: { xs: 21, md: 24 }, lineHeight: 1.2 }}>
				{plan ? money(plan.subtotalCents) : pending ? "Checking…" : "—"}
			</Typography>
			{best && <Typography variant="caption" sx={{ color: tokens.save, fontWeight: 700 }}>Lowest verified total</Typography>}
			{plan && <Typography variant="body2" sx={{ fontWeight: 600 }}>{shopsIn(plan)}</Typography>}
			{note && <Typography variant="body2" sx={{ color: plan && plan.savingsCents > 0 ? tokens.save : tokens.ink2 }}>{note}</Typography>}
			{children}
		</Box>
	);
}

function PurchaseList({ title, plan, baseline = false }: { title: string; plan: BasketPlan; baseline?: boolean }) {
	return (
		<Stack spacing={1}>
			<Typography component="h3" sx={{ fontWeight: 800 }}>{title}</Typography>
			{plan.groups.map(({ shop, when, purchases }) => {
				const label = `${shopTypeName(shop)} · ${when === "this_week" ? "Buy this week" : "Wait for next week"}`;
				return <Box key={`${shop}:${when}`} component="section" aria-label={label}
					sx={{ minWidth: 0, border: `1px solid ${tokens.line}`, borderRadius: 2.5, p: 1.25 }}>
					<Stack direction="row" spacing={0.75} alignItems="center">
						<StoreLogo shopType={shop} decorative />
						<Typography component="h4" variant="body2" sx={{ fontWeight: 700 }}>
							{label}
						</Typography>
					</Stack>
					<Box component="ul" sx={{ listStyle: "none", m: 0, p: 0 }}>
						{purchases.map((line) => (
							<Box component="li" key={line.productId} sx={{ borderTop: `1px solid ${tokens.line}`, mt: 1, pt: 1,
								display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 1, overflowWrap: "anywhere" }}>
								<Box>
									<Typography variant="body2" sx={{ fontWeight: 700 }}>{line.name}</Typography>
									<Typography variant="body2">{line.quantity} × {money(line.unitCents)} each</Typography>
									<Typography variant="caption" color="text.secondary" component="p">
										{line.validFrom && line.validTo
											? `Catalogue · ${formatStartDate(line.validFrom)} to ${formatStartDate(line.validTo)}`
											: "Shelf price"} · Observed {quoteDate.format(new Date(line.observedAt))} Sydney time
									</Typography>
								</Box>
								<Box sx={{ textAlign: "right" }}>
									<Typography variant="body2" sx={{ fontWeight: 800 }}>{money(line.subtotalCents)}</Typography>
									{!baseline && <Typography variant="caption" sx={{ color: line.savingsCents > 0 ? tokens.save : tokens.ink2 }}>
										{line.savingsCents === 0 ? "Same as usual shop" : difference(line.savingsCents)}
									</Typography>}
								</Box>
							</Box>
						))}
					</Box>
				</Box>;
			})}
		</Stack>
	);
}

export default function FavoriteBasket({ items }: { items: readonly FavoriteItem[] }) {
	const headingId = useId();
	const pickerId = useId();
	const detailsId = useId();
	const [selected, setSelected] = useState<Record<string, string>>({});
	const [picking, setPicking] = useState(false);
	const [showDetails, setShowDetails] = useState(false);
	const [baselineShop, setBaselineShop] = useState<BasketShop>(ShopTypes.COLES);
	const [allowSplitStores, setAllowSplitStores] = useState(false);
	const active = items.filter((item) => selected[item.productId] !== undefined);
	const { quote, lastUpdated, isLoading, retry } = useBasketQuotes(active.map((item) => item.productId));

	const selections = active.map((item) => ({
		productId: item.productId,
		name: itemName(item),
		quantity: Number(selected[item.productId]),
	}));
	const estimate = quote?.current ? estimateBasketSavings({
		selections, currentByProduct: quote.current, upcomingByProduct: quote.upcoming, baselineShop, allowSplitStores,
	}) : null;

	function toggle(item: FavoriteItem) {
		setSelected((previous) => {
			const next = { ...previous };
			if (next[item.productId] !== undefined) delete next[item.productId];
			else next[item.productId] = "1";
			return next;
		});
	}

	const week = estimate?.buyThisWeek;
	const wait = estimate?.waitForSpecials;
	const best = wait ?? week;
	const extraWaitSavings = estimate?.additionalWaitSavingsCents;
	const otherShop = baselineShop === ShopTypes.COLES ? ShopTypes.WOOLWORTHS : ShopTypes.COLES;
	const comparedAtBoth = estimate?.singleStoreComparison.comparableLineCount ?? 0;
	const missingOtherPrices = (estimate?.comparableLineCount ?? 0) - comparedAtBoth;
	const catalogueStatus = quote?.error === "upcoming" ? "unavailable" : quote?.checkingUpcoming ? "loading" : "ready";
	const weekNote = week && (week.savingsCents > 0
		? `${difference(week.savingsCents)} vs usual shop`
		: missingOtherPrices > 0 ? "Based on verified prices" : "Same total as usual shop");
	const waitNote = catalogueStatus === "unavailable" ? "Catalogue prices unavailable"
		: catalogueStatus === "loading" ? undefined
		: week ? "No verified lower price" : "A current baseline is needed";

	return (
		<Stack component="section" aria-labelledby={headingId} spacing={1.5} sx={{
			p: { xs: 1.5, sm: 2.25 }, minWidth: 0,
			border: `1px solid ${tokens.line}`, borderRadius: "16px", bgcolor: tokens.surface, boxShadow: tokens.cardShadow,
		}}>
			<Stack direction="row" spacing={1.25} alignItems="center" justifyContent="space-between" useFlexGap flexWrap="wrap">
				<Stack direction="row" spacing={1} alignItems="center">
					<Box sx={{ width: 40, height: 40, display: "grid", placeItems: "center", flexShrink: 0,
						borderRadius: 2.5, bgcolor: tokens.brandTint, color: tokens.brand }}>
						<ShoppingBasketOutlinedIcon fontSize="small" />
					</Box>
					<Box>
						<Typography id={headingId} component="h2" sx={{ fontFamily: DISPLAY_FONT, fontWeight: 800, fontSize: { xs: 19, sm: 22 } }}>
							Shopping basket
						</Typography>
						<Typography variant="body2" color="text.secondary">
							{active.length ? `${active.length} selected` : "Choose favourites to estimate your shop."}
						</Typography>
					</Box>
				</Stack>
				<Button variant={active.length ? "outlined" : "contained"} onClick={() => setPicking(!picking)}
					aria-expanded={picking} aria-controls={pickerId} sx={{ minHeight: 44 }}>
					{picking ? "Done choosing" : active.length ? "Edit basket" : "Choose favourites"}
				</Button>
			</Stack>

			<Collapse id={pickerId} in={picking} unmountOnExit>
				<Box component="ul" aria-label="Choose basket items" sx={{
					listStyle: "none", m: 0, p: 0.75, maxHeight: "19rem", overflowY: "auto",
					border: `1px solid ${tokens.line}`, borderRadius: 2.5,
				}}>
					{items.map((item) => {
						const value = selected[item.productId];
						const checked = value !== undefined;
						return <Box component="li" key={item.id} sx={{
							display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "center", gap: 0.5, minHeight: 48,
						}}>
							<FormControlLabel sx={{ m: 0, minWidth: 0, overflowWrap: "anywhere", "& .MuiFormControlLabel-label": { fontSize: 14 } }}
								control={<Checkbox checked={checked} onChange={() => toggle(item)} />}
								label={itemName(item)}
							/>
							{checked && <TextField size="small" type="number" label="Qty" value={value} error={!validQuantity(value)}
								onChange={(event) => {
									const quantity = event.target.value;
									setSelected((previous) => ({ ...previous, [item.productId]: quantity }));
								}}
								slotProps={{ htmlInput: { min: 1, step: 1, inputMode: "numeric", "aria-label": `Quantity for ${itemName(item)}` } }}
								sx={{ width: 75, mr: 0.5, "& input": { minHeight: 28 } }}
							/>}
						</Box>;
					})}
				</Box>
			</Collapse>

			{active.length > 0 && (
				<Stack spacing={1.5}>
					{isLoading && <Typography role="status" variant="body2" color="text.secondary">Checking basket prices…</Typography>}
					{quote?.error && <Alert severity={quote.error === "current" ? "error" : "warning"}
						action={<Button color="inherit" size="small" onClick={retry}>Retry</Button>}>
						{quote.error === "current" ? "Couldn't load basket prices." : "Couldn't load next-week offers. This week's prices are available."}
					</Alert>}
					{estimate && <>
						<BasketPriceTable estimate={estimate} catalogueStatus={catalogueStatus} />
						<Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} useFlexGap flexWrap="wrap">
							<Typography variant="body2" role="status" color="text.secondary">
								{best ? (
									<>
										<Box component="strong" sx={{ color: tokens.save }}>Lowest verified total {money(best.subtotalCents)}</Box>
										{" · "}{shopsIn(best)}
										{wait && " · Includes next-week specials"}
										{estimate.comparableLineCount < estimate.selectedLineCount &&
											` · ${estimate.comparableLineCount} of ${estimate.selectedLineCount} items`}
									</>
								) : "A verified total is unavailable."}
							</Typography>
							<Button variant="text" endIcon={<ExpandMoreIcon sx={{ transform: showDetails ? "rotate(180deg)" : undefined }} />}
								aria-expanded={showDetails} aria-controls={detailsId} onClick={() => setShowDetails((visible) => !visible)}
								sx={{ minHeight: 44 }}>
								{showDetails ? "Hide shopping options and details" : "Shopping options and details"}
							</Button>
						</Stack>
						<Collapse id={detailsId} in={showDetails} unmountOnExit>
							<Stack spacing={2}>
								<Stack direction={{ xs: "column", sm: "row" }} alignItems={{ xs: "stretch", sm: "center" }} spacing={1.25}>
									<Stack spacing={0.5}>
										<Typography variant="body2" sx={{ fontWeight: 700 }}>Usual shop</Typography>
										<SegmentedControl<BasketShop> value={baselineShop} options={shopOptions}
											onChange={setBaselineShop} ariaLabel="Usual shop" height={40} fullWidth />
									</Stack>
									<FormControlLabel sx={{ alignSelf: { xs: "flex-start", sm: "flex-end" }, m: 0 }}
										label="Buy from both shops if cheaper"
										control={<Switch checked={allowSplitStores} onChange={(_, checked) => setAllowSplitStores(checked)} />}
									/>
								</Stack>
								<Typography variant="body2" role="status" color="text.secondary">
									{estimate.baseline
										? `Estimate for ${estimate.comparableLineCount} of ${estimate.selectedLineCount} selected items · Usual shop this week: ${shopTypeName(baselineShop)} ${money(estimate.baseline.subtotalCents)}`
										: "Unable to estimate this basket with the current prices."}
								</Typography>
								{missingOtherPrices > 0 && <Typography variant="body2" color="text.secondary">
									{shopTypeName(otherShop)} has no verified current price for {missingOtherPrices} of {estimate.comparableLineCount} items in this estimate.
								</Typography>}
								<Box sx={{ display: "grid", gridTemplateColumns: { xs: "minmax(0, 1fr)", sm: "repeat(2, minmax(0, 1fr))" }, gap: 1 }}>
									<PlanAmount label="Buy this week" plan={week ?? null} note={weekNote ?? undefined} best={!!week && !wait} />
									<PlanAmount label="Wait for specials" plan={wait ?? null} pending={catalogueStatus === "loading"}
										best={!!wait} note={wait ? `${difference(wait.savingsCents)} vs usual shop` : waitNote}>
										{extraWaitSavings != null && <Typography variant="body2" sx={{ color: tokens.save }}>
											{difference(extraWaitSavings)} more than buying this week
										</Typography>}
										{wait && <Box component="ul" aria-label="Items to wait for" sx={{ m: 0, pl: 2.25 }}>
											{wait.groups.filter(({ when }) => when === "next_week").flatMap(({ shop, purchases }) =>
												purchases.map((line) => (
													<Typography component="li" key={line.productId} variant="body2" sx={{ overflowWrap: "anywhere" }}>
														{line.name} · {shopTypeName(shop)} {line.validFrom && `from ${formatStartDate(line.validFrom)}`}
													</Typography>
												)),
											)}
										</Box>}
									</PlanAmount>
								</Box>
								<Typography variant="caption" color="text.secondary">Product subtotals exclude delivery and travel.</Typography>
								{comparedAtBoth > 0 && (
									<Box sx={{ bgcolor: tokens.brandTint, borderRadius: 2.5, px: 1.5, py: 1 }}>
										<Typography variant="body2" sx={{ fontWeight: 700 }}>
											Single-shop totals for the same {comparedAtBoth} of {estimate.selectedLineCount} selected items
										</Typography>
										<Stack direction="row" spacing={2} useFlexGap flexWrap="wrap">
											{shops.map((shop) => {
												const plan = estimate.singleStoreComparison.byShop[shop];
												return <Typography key={shop} variant="body2">
													{shopTypeName(shop)} <strong>{plan ? money(plan.subtotalCents) : "—"}</strong>
													{plan && shop !== baselineShop ? ` · ${difference(plan.savingsCents)}` : ""}
												</Typography>;
											})}
										</Stack>
									</Box>
								)}
								{lastUpdated && <Stack spacing={0.25}>
									{shops.map((shop) => {
										const at = lastUpdated.shops[String(shop)];
										const date = at ? new Date(at) : null;
										return date && Number.isFinite(date.getTime())
											? <Typography key={shop} variant="caption" color="text.secondary">
												{shopTypeName(shop)} feed last updated {quoteDate.format(date)} Sydney time
											</Typography> : null;
									})}
								</Stack>}
								{estimate.baseline && <PurchaseList title={`Baseline · ${shopTypeName(baselineShop)}`} plan={estimate.baseline} baseline />}
								{estimate.buyThisWeek && <PurchaseList title="Buy this week" plan={estimate.buyThisWeek} />}
								{estimate.waitForSpecials && <PurchaseList title="Wait for specials" plan={estimate.waitForSpecials} />}
							</Stack>
						</Collapse>
					</>}
				</Stack>
			)}
		</Stack>
	);
}
