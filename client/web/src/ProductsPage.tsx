import * as React from "react";
import { useState, useEffect } from "react";
import Box from "@mui/material/Box";
import {
	Button,
	Stack,
	Select,
	Container,
	MenuItem,
	Typography,
	Card,
	Pagination,
	LinearProgress,
	IconButton,
	InputBase,
	Dialog,
	DialogContent,
	CircularProgress,
} from "@mui/material";
import FavoriteIcon from "@mui/icons-material/Favorite";
import FavoriteBorderIcon from "@mui/icons-material/FavoriteBorder";
import SearchIcon from "@mui/icons-material/Search";
import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import EventIcon from "@mui/icons-material/Event";
import { useMediaQuery, useTheme } from "@mui/material";
import { SHOP_OPTIONS, shopColors, shopTypeName } from "./constants/shopTypes";
import {
	fetchLastUpdated,
	fetchProducts,
	FIRST_PRODUCTS_PAGE,
	formatUpdatedDate,
	isStale,
	readPrefetchedProducts,
	type LastUpdated,
	type ProductRow,
} from "./api/products";
import { useDebounce } from "./hooks/useDebounce";
import StoreChip from "./components/StoreChip";
import StoreLogo from "./components/StoreLogo";
import { fetchBestMatchesByProducts, type CompareProduct } from "./api/compare";
import { fetchUpcomingByProducts, type UpcomingSpecial } from "./api/upcoming";
import { upcomingLine } from "./utils/waitAdvice";
import { addFavorite, fetchFavorites, removeFavorite } from "./api/favorites";
import { useAuth } from "react-oidc-context";
import { useTour } from "./hooks/useTour";
import TourButton from "./components/TourButton";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import { Tooltip } from "@mui/material";
import SearchByDescriptionDialog from "./components/SearchByDescriptionDialog";
import { DISPLAY_FONT, tokens } from "./theme";

const CompareDialog = React.lazy(() => import("./components/CompareDialog"));

function formatSize(row: ProductRow) {
	if (row.size && row.size.trim() !== "") return row.size;
	const v = row.sizeValue;
	const u = row.sizeUnit;
	if (v != null && u) return `${v} ${u}`;
	if (v != null) return String(v);
	if (u) return u;
	return "";
}

function formatPrice(price?: number) {
	if (price == null || !Number.isFinite(price)) return "-";
	return `$${price.toFixed(2)}`;
}

function rankedTarget(row: ProductRow): CompareProduct | undefined {
	const ranked = row.rankedSavings;
	if (!ranked) return;
	return {
		productId: ranked.otherProductId,
		name: ranked.otherName,
		shopType: ranked.otherShopType,
		price: ranked.otherPriceCents / 100,
		matchType: "same_product",
		catalogueRegion: ranked.otherCatalogueRegion,
	};
}

/** "Updated 21 Oct · 2 stores": green while fresh, amber once older than a week. */
function FreshnessChip({ data }: { data: LastUpdated | null }) {
	const label = formatUpdatedDate(data?.lastUpdatedAt);
	if (!data || !label) return null;
	const stale = isStale(data.lastUpdatedAt);
	const shops = Object.entries(data.shops);
	const storeCount = shops.filter(([, iso]) => iso).length;
	const perShop = shops
		.map(([type, iso]) => `${shopTypeName(Number(type))}: ${formatUpdatedDate(iso) ?? "no data"}`)
		.join(" · ");
	return (
		<Box
			component="span"
			title={perShop}
			sx={{
				display: "inline-flex",
				alignItems: "center",
				gap: 0.75,
				height: 26,
				px: 1.25,
				borderRadius: 999,
				bgcolor: stale ? tokens.promoTint : tokens.saveTint,
				color: stale ? tokens.promo : tokens.save,
				fontSize: 12,
				fontWeight: 600,
				whiteSpace: "nowrap",
			}}
		>
			<Box
				component="span"
				aria-hidden="true"
				sx={{ width: 7, height: 7, borderRadius: "50%", bgcolor: "currentColor" }}
			/>
			Updated {label} · {storeCount} {storeCount === 1 ? "store" : "stores"}
		</Box>
	);
}

type Recommendation = {
	/** Full sentence used from tablet width up. */
	text: string;
	save: boolean;
	kind: "same" | "cheaper" | "save";
	amount: string;
	otherShopType: number;
};

/** Phone wording for the card's comparison line: the other store's logo stands in for its name. */
function ShortRecommendation({ rec }: { rec: Recommendation }) {
	const logo = <StoreLogo shopType={rec.otherShopType} size={14} />;
	if (rec.kind === "same") return <>Same at {logo}</>;
	if (rec.kind === "cheaper") return <>{logo} {rec.amount} cheaper</>;
	return <>Save {rec.amount} vs {logo}</>;
}

function ProductImage({
	src,
	alt,
}: {
	src?: string | null;
	alt: string;
}) {
	const [failed, setFailed] = React.useState(false);
	if (!src || failed) {
		const initial =
			alt && alt.trim() !== "" ? alt.trim().charAt(0).toUpperCase() : "?";
		return (
			<Box
				aria-hidden="true"
				sx={{ color: tokens.ink3, fontSize: { xs: 32, sm: 44 }, fontWeight: 700, fontFamily: DISPLAY_FONT }}
			>
				{initial}
			</Box>
		);
	}

	return (
		<Box
			component="img"
			src={src}
			alt={alt}
			loading="lazy"
			onError={() => setFailed(true)}
			sx={{
				height: "100%",
				width: "100%",
				objectFit: "contain",
				// Product shots sit on white; multiply lets them blend into the image ground.
				mixBlendMode: "multiply",
			}}
		/>
	);
}

export default function ProductsPage() {
	const theme = useTheme();
	const isXs = useMediaQuery(theme.breakpoints.down("sm"));
	const isMdDown = useMediaQuery(theme.breakpoints.down("md"));
	const { isAuthenticated } = useAuth();
	const [rows, setRows] = useState<ProductRow[]>([]);
	const [rowCount, setRowCount] = useState(0);
	const [loading, setLoading] = useState(false);
	const [search, setSearch] = useState("");
	const [shopType, setShopType] = useState("");
	const [paginationModel, setPaginationModel] = useState({
		page: 0,
		pageSize: FIRST_PRODUCTS_PAGE.pageSize,
	});
	const [refreshTick, setRefreshTick] = useState(0);
	const rankingVersion = React.useRef<string | undefined>(undefined);
	const [rankingExpiry, setRankingExpiry] = useState<string | null>(null);
	const [favoriteIds, setFavoriteIds] = useState<Set<string>>(new Set());
	const [favoriteBusyIds, setFavoriteBusyIds] = useState<string[]>([]);
	const [compareDataMap, setCompareDataMap] = useState<Record<string, CompareProduct | null>>({});
	// BTS-163: next-week catalogue prices for the cards on this page and their other-store matches.
	const [upcomingMap, setUpcomingMap] = useState<Record<string, UpcomingSpecial | null>>({});

	// Compare dialog state
	const [compareOpen, setCompareOpen] = useState(false);
	const [compareKeyword, setCompareKeyword] = useState<string>("");
	const [compareSourceShop, setCompareSourceShop] = useState<
		number | undefined
	>(undefined);
	const [compareSourceProductId, setCompareSourceProductId] = useState<
		string | undefined
	>(undefined);
	const [compareSourceProduct, setCompareSourceProduct] = useState<
		CompareProduct | undefined
	>(undefined);
	const [compareTarget, setCompareTarget] = useState<CompareProduct>();

	// AI search dialog state
	const [aiSearchOpen, setAiSearchOpen] = useState(false);
	const [aiSearchExhausted, setAiSearchExhausted] = useState(false);

	// Data freshness for the header chip and the compare dialog (BTS-161).
	const [lastUpdated, setLastUpdated] = useState<LastUpdated | null>(null);
	useEffect(() => {
		let active = true;
		fetchLastUpdated()
			.then((data) => {
				if (active) setLastUpdated(data);
			})
			.catch((e) => {
				// eslint-disable-next-line no-console
				console.error("Failed to load last-updated", e);
			});
		return () => {
			active = false;
		};
	}, []);

	const debouncedName = useDebounce(search, 350);
	const { startTour, autoStart } = useTour();

	const handleCompare = (
		productId: string,
		name?: string,
		shopTypeValue?: number | string | null,
		row?: ProductRow,
	) => {
		if (row?.rankedSavings && rankingExpiry && Date.parse(rankingExpiry) <= Date.now()) return;
		if (!name) {
			alert("No product name available for comparison.");
			return;
		}
		setCompareKeyword(name);
		setCompareSourceProductId(productId);
		setCompareTarget(row && rankedTarget(row));
		const source = Number(shopTypeValue ?? NaN);
		setCompareSourceShop(
			Number.isFinite(source) ? (source as number) : undefined,
		);
		if (row) {
			const shopTypeNum = Number(row.shopType ?? NaN);
			const sizeValue = row.sizeValue ?? null;
			const price = row.price ?? null;
			setCompareSourceProduct({
				productId: row.productId,
				name: row.name,
				shopType: Number.isFinite(shopTypeNum) ? shopTypeNum : NaN,
				brand: undefined,
				sizeValue,
				sizeUnit: row.sizeUnit ?? null,
				size: row.size ?? null,
				price,
				catalogueRegion: row.rankedSavings?.ownCatalogueRegion,
				pricePerUnit:
					price != null && sizeValue != null && sizeValue > 0
						? price / sizeValue
						: null,
			});
		} else {
			setCompareSourceProduct(undefined);
		}
		setCompareOpen(true);
	};

	const setFavoriteBusy = React.useCallback((productId: string, busy: boolean) => {
		setFavoriteBusyIds((prev) => {
			if (busy) {
				return prev.includes(productId) ? prev : [...prev, productId];
			}
			return prev.filter((item) => item !== productId);
		});
	}, []);

	const handleToggleFavorite = React.useCallback(
		async (productId: string) => {
			if (!isAuthenticated) {
				alert("Please sign in to add items to My Favorites.");
				return;
			}
			if (favoriteBusyIds.includes(productId)) return;
			const wasFavorite = favoriteIds.has(productId);
			setFavoriteBusy(productId, true);
			setFavoriteIds((prev) => {
				const next = new Set(prev);
				if (wasFavorite) {
					next.delete(productId);
				} else {
					next.add(productId);
				}
				return next;
			});
			try {
				if (wasFavorite) {
					await removeFavorite(productId);
				} else {
					await addFavorite(productId);
				}
			} catch (e) {
				setFavoriteIds((prev) => {
					const next = new Set(prev);
					if (wasFavorite) {
						next.add(productId);
					} else {
						next.delete(productId);
					}
					return next;
				});
				// eslint-disable-next-line no-console
				console.error("Failed to toggle favorite", e);
			} finally {
				setFavoriteBusy(productId, false);
			}
		},
		[
			favoriteBusyIds,
			favoriteIds,
			isAuthenticated,
			setFavoriteBusy,
		],
	);

	const hasAutoStarted = React.useRef(false);
	useEffect(() => {
		if (!hasAutoStarted.current && rows.length > 0) {
			hasAutoStarted.current = true;
			autoStart();
		}
	}, [rows, autoStart]);

	// Fetch when filters or pagination changes
	useEffect(() => {
		let active = true;
		const doFetch = async () => {
			try {
				setLoading(true);
				const page = paginationModel.page + 1; // backend is 1-based
				const pageSize = paginationModel.pageSize;
				const shopTypeNumber =
					shopType.trim() === "" ? undefined : Number(shopType);
				const params = {
					page,
					pageSize,
					name: debouncedName || undefined,
					shopType: Number.isFinite(shopTypeNumber)
						? (shopTypeNumber as number)
						: undefined,
				};
				const defaultBrowse = !params.name?.trim() && params.shopType === undefined;
				if (!defaultBrowse) rankingVersion.current = undefined;
				const canUsePrefetch = refreshTick === 0 && page === FIRST_PRODUCTS_PAGE.page &&
					pageSize === FIRST_PRODUCTS_PAGE.pageSize && defaultBrowse && !rankingVersion.current;
				const prefetched = canUsePrefetch ? readPrefetchedProducts() : undefined;
				const result = prefetched ?? await fetchProducts({
					...params, rankingVersion: defaultBrowse ? rankingVersion.current : undefined,
				});
				if (!active) return;
				rankingVersion.current = defaultBrowse ? result.rankingVersion : undefined;
				setRankingExpiry(result.rankingValidUntilUtc ?? null);
				if (result.page !== page) {
					setPaginationModel((current) => ({ ...current, page: result.page - 1 }));
				}
				setRows(result.items);
				setRowCount(result.total);
			} catch (e) {
				if (active) console.error(e);
			} finally {
				if (active) setLoading(false);
			}
		};
		void doFetch();
		return () => { active = false; };
	}, [
		debouncedName,
		shopType,
		paginationModel.page,
		paginationModel.pageSize,
		refreshTick,
	]);

	useEffect(() => {
		if (!rankingExpiry) return;
		const timer = window.setTimeout(() => {
			setCompareOpen(false);
			setRows([]);
			setPaginationModel((current) => current.page === 0 ? current : { ...current, page: 0 });
			setRefreshTick((tick) => tick + 1);
		}, Math.max(0, Date.parse(rankingExpiry) - Date.now()));
		return () => window.clearTimeout(timer);
	}, [rankingExpiry]);

	useEffect(() => {
		let active = true;
		if (!isAuthenticated) {
			setFavoriteIds(new Set());
			return () => {
				active = false;
			};
		}
		const loadFavorites = async () => {
			try {
				const data = await fetchFavorites();
				if (!active) return;
				setFavoriteIds(new Set(data.map((item) => item.productId)));
			} catch (e) {
				// eslint-disable-next-line no-console
				console.error("Failed to load favorites", e);
			}
		};
		void loadFavorites();
		return () => {
			active = false;
		};
	}, [isAuthenticated]);

	useEffect(() => {
		if (rows.length === 0) {
			setCompareDataMap({});
			return;
		}
		setCompareDataMap({});
		let cancelled = false;

		// BTS-153: one batch request for the whole page. Previously this fired one
		// request per product (3 at a time), which also forced extra Lambda cold starts.
		const loadBestMatches = async () => {
			const ids = rows.filter((row) => !row.rankedSavings).map((row) => row.productId);
			if (ids.length === 0) return;
			try {
				const best = await fetchBestMatchesByProducts(ids);
				if (cancelled) return;
				setCompareDataMap(best);
			} catch {
				if (cancelled) return;
				setCompareDataMap(
					Object.fromEntries(ids.map((id) => [id, null])),
				);
			}
		};

		void loadBestMatches();

		return () => {
			cancelled = true;
		};
	}, [rows]);

	// BTS-163: fetched once the best matches are in, so the other store's next-week price can be
	// compared too. A failure only hides the "next week" line; nothing else on the card depends on it.
	useEffect(() => {
		if (rows.length === 0) {
			setUpcomingMap({});
			return;
		}
		const matchesLoaded = rows.every((row) => row.rankedSavings || row.productId in compareDataMap);
		if (!matchesLoaded) return;

		let cancelled = false;
		const ids = rows.map((row) => row.productId);
		for (const row of rows) {
			const targetId = row.rankedSavings?.otherProductId ?? compareDataMap[row.productId]?.productId;
			if (targetId) ids.push(targetId);
		}
		fetchUpcomingByProducts(ids)
			.then((map) => {
				if (!cancelled) setUpcomingMap(map);
			})
			.catch(() => {
				if (!cancelled) setUpcomingMap({});
			});
		return () => {
			cancelled = true;
		};
	}, [rows, compareDataMap]);

	const totalPages = Math.max(
		1,
		Math.ceil(rowCount / Math.max(1, paginationModel.pageSize)),
	);

	const resetToFirstPage = () =>
		setPaginationModel((prev) => (prev.page === 0 ? prev : { ...prev, page: 0 }));

	// One product card; the list renders it in a staggered two-column layout on phones
	// and a regular grid from tablet width up.
	const renderCard = (row: ProductRow) => {
		const sizeText = formatSize(row);
		const isFavorite = favoriteIds.has(row.productId);
		const favoriteBusy = favoriteBusyIds.includes(row.productId);
		const compared = rankedTarget(row) ?? compareDataMap[row.productId];
		const catalogueRegion = row.rankedSavings?.ownCatalogueRegion ?? compared?.catalogueRegion;
		// Same comparison as before; only the wording and colour changed (BTS-161).
		let recommendation: Recommendation | null = null;
		if (compared && row.price != null && compared.price != null) {
			const diff = row.rankedSavings ? row.rankedSavings.differenceCents / 100 : compared.price - row.price;
			const other = shopTypeName(compared.shopType);
			const otherShopType = compared.shopType;
			const amount = `$${Math.abs(diff).toFixed(2)}`;
			if (Math.abs(diff) < 0.001) {
				recommendation = { text: `Same price at ${other}`, save: false, kind: "same", amount, otherShopType };
			} else if (diff < 0) {
				recommendation = {
					text: `${other} is ${amount} cheaper`,
					save: false,
					kind: "cheaper",
					amount,
					otherShopType,
				};
			} else {
				recommendation = { text: `Save ${amount} vs ${other}`, save: true, kind: "save", amount, otherShopType };
			}
		}
		const nextWeek = upcomingLine({
			herePrice: row.price,
			hereShopType: Number(row.shopType),
			hereNext: upcomingMap[row.productId],
			otherPrice: compared?.price ?? null,
			otherShopType: compared?.shopType ?? null,
			otherNext: compared?.productId ? upcomingMap[compared.productId] : null,
			shopName: shopTypeName,
		});
		const priceText = (
			<Typography
				component="p"
				sx={{
					m: 0,
					fontFamily: DISPLAY_FONT,
					fontWeight: 800,
					letterSpacing: "-0.02em",
					fontSize: { xs: 18, sm: 26 },
					lineHeight: 1.1,
					fontVariantNumeric: "tabular-nums",
					...(isXs && {
						flex: 1,
						minWidth: 0,
						whiteSpace: "nowrap",
						overflow: "hidden",
						textOverflow: "ellipsis",
					}),
				}}
			>
				{formatPrice(row.price)}
			</Typography>
		);
		const compareButton = (
			<Button
				className="compare-btn"
				variant="contained"
				fullWidth={!isXs}
				sx={{
					mt: { sm: "auto" },
					height: { xs: 28, sm: 44 },
					// Phones: a small, light button; the hit area stays 40px.
					...(isXs && {
						position: "relative",
						flexShrink: 0,
						minWidth: 0,
						px: 1.25,
						fontSize: 12,
						bgcolor: tokens.brandTint,
						color: tokens.brand,
						boxShadow: "none",
						"&:hover": { bgcolor: "#E2E3FD", boxShadow: "none" },
						"&::after": { content: '""', position: "absolute", inset: "-6px -2px" },
					}),
				}}
				onClick={() => handleCompare(row.productId, row.name, row.shopType, row)}
			>
				{isXs ? "Compare" : "Compare prices"}
			</Button>
		);
		return (
			<Card
				key={row.productId}
				className="product-card"
				sx={{
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
					borderRadius: { xs: "12px", sm: "16px" },
					transition: "box-shadow .2s ease, border-color .2s ease",
					"&:hover": {
						borderColor: tokens.lineStrong,
						boxShadow: "0 1px 2px rgba(20,22,30,.06), 0 16px 32px rgba(20,22,30,.08)",
					},
				}}
			>
				<Box
					sx={{
						position: "relative",
						height: { xs: 72, sm: 150 },
						bgcolor: tokens.imageGround,
						borderBottom: `1px solid ${tokens.line}`,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						p: { xs: 0.75, sm: 1.5 },
					}}
				>
					<ProductImage src={row.imageUrl} alt={row.name} />
				{/* Phones: the store logo replaces the store-name chip. */}
				{isXs && (
					<StoreLogo shopType={row.shopType} size={18} sx={{ position: "absolute", top: 6, left: 6 }} />
				)}
					<IconButton
						className="favorite-btn"
						onClick={() => void handleToggleFavorite(row.productId)}
						disabled={favoriteBusy}
						aria-label={
							isFavorite
								? "Remove from My Favorites"
								: "Add to My Favorites"
						}
						aria-pressed={isFavorite}
						sx={{
							position: "absolute",
							top: { xs: 4, sm: 12 },
							right: { xs: 4, sm: 12 },
							width: { xs: 30, sm: 40 },
							height: { xs: 30, sm: 40 },
							// Phones: a smaller circle, the hit area stays 40px.
							...(isXs && { "&::after": { content: '""', position: "absolute", inset: -5 } }),
							bgcolor: tokens.surface,
							border: `1px solid ${tokens.line}`,
							boxShadow: "0 2px 8px rgba(20,22,30,.1)",
							color: isFavorite ? tokens.fav : tokens.ink3,
							"&:hover": { bgcolor: tokens.surface, color: tokens.fav },
						}}
					>
						{isFavorite ? (
							<FavoriteIcon sx={{ fontSize: { xs: 16, sm: 19 } }} />
						) : (
							<FavoriteBorderIcon sx={{ fontSize: { xs: 16, sm: 19 } }} />
						)}
					</IconButton>
				</Box>
				<Box
					sx={{
						p: { xs: "6px 8px 8px", sm: "14px 15px 16px" },
						display: "flex",
						flexDirection: "column",
						gap: { xs: 0.375, sm: 1.125 },
						flex: 1,
						minWidth: 0,
					}}
				>
					<Box sx={{ display: { xs: "none", sm: "flex" }, alignItems: "center", gap: 1, flexWrap: "wrap", minWidth: 0 }}>
						<StoreChip shopType={row.shopType} size="small" />
						{sizeText && (
							<Typography component="span" sx={{ fontSize: { xs: 11, sm: 12 }, color: tokens.ink3 }}>
								{sizeText}
							</Typography>
						)}
					</Box>
					<Typography
						component="h3"
						sx={{
							m: 0,
							fontSize: { xs: 12.5, sm: 15 },
							lineHeight: { xs: 1.25, sm: 1.35 },
							fontWeight: 600,
							display: "-webkit-box",
							WebkitLineClamp: 2,
							WebkitBoxOrient: "vertical",
							overflow: "hidden",
							minHeight: { xs: 0, sm: 40 },
						}}
					>
						{row.name || "-"}
					</Typography>
					{isXs ? (
						// Phones: price and a small Compare button share one row.
						<Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
							{priceText}
							{compareButton}
						</Box>
					) : (
						priceText
					)}
					{row.promoText && (
						<Box
							component="span"
							title={row.promoText}
							sx={{
								alignSelf: "flex-start",
								maxWidth: "100%",
								px: 1,
								py: { xs: 0.25, sm: 0.375 },
								borderRadius: 999,
								bgcolor: tokens.promoTint,
								color: tokens.promo,
								fontSize: { xs: 10, sm: 11.5 },
								fontWeight: 600,
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap",
							}}
						>
							{row.promoText}
						</Box>
					)}
					{catalogueRegion && (
						<Typography component="span" sx={{ fontSize: 11, color: tokens.ink2 }}>
							{catalogueRegion} catalogue price
						</Typography>
					)}
					{/* Phones: the comparison line also carries the size, and is skipped when it has neither. */}
					{(recommendation || sizeText || !isXs) && (
						<Box sx={{ minHeight: { xs: 0, sm: 20 }, display: "flex", alignItems: "center" }}>
						{recommendation && (
							<Typography
								component="span"
								className="recommendation-text"
								sx={{
									display: "inline-flex",
									alignItems: "center",
									gap: 0.5,
									fontSize: { xs: 11.5, sm: 13 },
									fontWeight: recommendation.save ? 700 : 600,
									color: recommendation.save ? tokens.save : tokens.ink2,
									fontVariantNumeric: "tabular-nums",
								}}
							>
								{recommendation.save && (
									<ArrowDownwardIcon aria-hidden="true" sx={{ fontSize: 14 }} />
								)}
								{isXs ? <ShortRecommendation rec={recommendation} /> : recommendation.text}
							</Typography>
						)}
						{isXs && sizeText && (
							<Typography
								component="span"
								sx={{ ml: "auto", pl: 1, fontSize: 10.5, color: tokens.ink3, whiteSpace: "nowrap" }}
							>
								{sizeText}
							</Typography>
						)}
					</Box>
					)}
					{nextWeek && (
						<Typography
							component="span"
							className="next-week-text"
							title={`${nextWeek.text} (next week's catalogue)`}
							sx={{
								display: "inline-flex",
								alignItems: "center",
								gap: 0.5,
								mt: { xs: 0, sm: -0.5 },
								fontSize: { xs: 11.5, sm: 13 },
								fontWeight: 600,
								color: tokens.promo,
								fontVariantNumeric: "tabular-nums",
								minWidth: 0,
								whiteSpace: "nowrap",
								overflow: "hidden",
								textOverflow: "ellipsis",
							}}
						>
							<EventIcon aria-hidden="true" sx={{ fontSize: 14, flexShrink: 0 }} />
							<Box component="span" sx={{ display: { xs: "none", sm: "inline" }, overflow: "hidden", textOverflow: "ellipsis" }}>
								{nextWeek.text}
							</Box>
							<Box component="span" sx={{ display: { xs: "inline", sm: "none" }, overflow: "hidden", textOverflow: "ellipsis" }}>
								{nextWeek.shopType === Number(row.shopType)
									? nextWeek.shortText
									: `${nextWeek.shortText.split(":")[0]}: ${formatPrice(nextWeek.price)}`}
							</Box>
							{isXs && nextWeek.shopType !== Number(row.shopType) && (
								<StoreLogo shopType={nextWeek.shopType} size={14} />
							)}
						</Typography>
					)}
					{!isXs && compareButton}
				</Box>
			</Card>
		);
	};

	return (
		<Box sx={{ width: "100%" }}>
			{/* Page header: a full-width white band under the app bar, as in the design;
			    its content shares the grid's container width so the edges line up. */}
			<Box
				component="section"
				sx={{ bgcolor: tokens.surface, borderBottom: `1px solid ${tokens.line}` }}
			>
				<Container
					maxWidth="lg"
					sx={{ px: { xs: 1.5, sm: 3 }, pt: { xs: 1, sm: 4, md: 5.5 }, pb: { xs: 1, sm: 3.5 } }}
				>
					{/* Text on the left; on wide screens a decorative illustration fills the space
					    to the right of the headline, above the search bar. */}
					<Box
						sx={{
							display: "flex",
							alignItems: "flex-end",
							justifyContent: "space-between",
							gap: 4,
						}}
					>
						<Box sx={{ minWidth: 0, flex: 1 }}>
							{/* Phones: the product count sits on the freshness row instead of its own line. */}
							<Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
								<FreshnessChip data={lastUpdated} />
								<Typography
									sx={{ display: { xs: "block", sm: "none" }, fontSize: 12, color: tokens.ink2, whiteSpace: "nowrap" }}
								>
									<Box component="strong" sx={{ color: tokens.ink, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
										{rowCount.toLocaleString("en-AU")}
									</Box>{" "}
									products
								</Typography>
							</Box>
							<Box sx={{ display: { xs: "none", sm: "block" }, maxWidth: 640 }}>
								<Typography
									component="h2"
									sx={{
										fontFamily: DISPLAY_FONT,
										fontWeight: 800,
										letterSpacing: "-0.03em",
										fontSize: { sm: 32, md: 40 },
										lineHeight: 1.08,
										mt: 2,
										mb: 1,
									}}
								>
									Compare Coles &amp; Woolworths.
									<br />
									Buy the cheaper one.
								</Typography>
								<Typography sx={{ color: tokens.ink2, fontSize: { sm: 16, md: 17 }, lineHeight: 1.5 }}>
									Grocery prices from both stores, matched product by product, with
									price history so you can see where it&apos;s cheaper.
								</Typography>
							</Box>
						</Box>
						<Box
							component="img"
							src="/hero-baskets.webp"
							alt=""
							aria-hidden="true"
							width={800}
							height={503}
							decoding="async"
							// Hidden below lg; lazy keeps phones and tablets from downloading it at all.
							loading="lazy"
							sx={{
								display: { xs: "none", lg: "block" },
								height: 232,
								width: "auto",
								flexShrink: 0,
								mr: -1,
								mb: -1.5,
								// Near-white image ground blends into the white band.
								mixBlendMode: "multiply",
								pointerEvents: "none",
								userSelect: "none",
							}}
						/>
					</Box>

					<Box
						sx={{
							mt: { xs: 1, sm: 3 },
							display: "flex",
							alignItems: "center",
							gap: { xs: 1, sm: 1.25 },
							p: { xs: 0, sm: 1.25 },
							bgcolor: tokens.surface,
							border: { xs: "none", sm: `1px solid ${tokens.line}` },
							borderRadius: "16px",
							boxShadow: {
								xs: "none",
								sm: "0 1px 2px rgba(20,22,30,.04), 0 8px 22px rgba(20,22,30,.06)",
							},
						}}
					>
						<Box
							id="search-input"
							sx={{
								flex: 1,
								minWidth: 0,
								display: "flex",
								alignItems: "center",
								gap: 1.25,
								height: { xs: 40, sm: 46 },
								px: 1.5,
								borderRadius: "12px",
								bgcolor: { xs: "#F7F8FA", sm: "transparent" },
								border: { xs: `1px solid ${tokens.line}`, sm: "none" },
							}}
						>
							<SearchIcon aria-hidden="true" sx={{ color: tokens.ink3, fontSize: 20 }} />
							<InputBase
								placeholder={isXs ? "Search products…" : "Search products: milk, Tim Tams, olive oil…"}
								inputProps={{ "aria-label": "Search products" }}
								value={search}
								onChange={(e) => {
									setSearch(e.target.value);
									resetToFirstPage();
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") setRefreshTick((v) => v + 1);
								}}
								sx={{ flex: 1, minWidth: 0, fontSize: { xs: 14, sm: 16 }, fontWeight: 500 }}
							/>
						</Box>
						<Tooltip
							title={
								aiSearchExhausted
									? "Daily AI search limit reached. Try again tomorrow."
									: "Describe what you're looking for (AI search, any language)"
							}
						>
							<span>
								<Button
									id="ai-search-btn"
									variant="outlined"
									onClick={() => setAiSearchOpen(true)}
									disabled={aiSearchExhausted}
									aria-label="Search by description with AI"
									sx={{
										height: { xs: 40, sm: 44 },
										minWidth: { xs: 40, sm: 0 },
										px: { xs: 0, sm: 2 },
										borderColor: aiSearchOpen ? tokens.brand : undefined,
									}}
								>
									<AutoAwesomeIcon aria-hidden="true" sx={{ color: tokens.brand, fontSize: 18 }} />
									<Box component="span" sx={{ display: { xs: "none", sm: "inline" }, ml: 1 }}>
										AI search
									</Box>
								</Button>
							</span>
						</Tooltip>
						<Button
							variant="contained"
							sx={{ height: 44, display: { xs: "none", sm: "inline-flex" } }}
							onClick={() => setRefreshTick((v) => v + 1)}
						>
							Search
						</Button>
						<TourButton onClick={startTour} disabled={compareOpen} />
					</Box>

					<Box
						sx={{
							mt: { xs: 1, sm: 2.25 },
							display: "flex",
							alignItems: "center",
							gap: 1,
							// Phones: the row scrolls sideways instead of wrapping.
							overflowX: "auto",
							mx: { xs: -1.5, sm: 0 },
							px: { xs: 1.5, sm: 0 },
							scrollbarWidth: "none",
							"&::-webkit-scrollbar": { display: "none" },
						}}
					>
						<Box
							id="shop-filter"
							role="group"
							aria-label="Filter by store"
							sx={{ display: "flex", gap: 1, flexShrink: 0 }}
						>
							{SHOP_OPTIONS.map((opt) => {
								const selected = shopType === opt.value;
								const dot = opt.value === "" ? null : shopColors(opt.value).main;
								return (
									<Button
										key={String(opt.value)}
										aria-pressed={selected}
										onClick={() => {
											setShopType(opt.value);
											resetToFirstPage();
											// Force refresh immediately after changing shop type
											setRefreshTick((v) => v + 1);
										}}
										sx={{
											height: 40,
											px: 1.75,
											borderRadius: 999,
											flexShrink: 0,
											whiteSpace: "nowrap",
											fontSize: { xs: 13, sm: 14 },
											border: "1px solid",
											borderColor: selected ? tokens.ink : tokens.line,
											bgcolor: selected ? tokens.ink : tokens.surface,
											color: selected ? "#ffffff" : tokens.ink2,
											"&:hover": {
												bgcolor: selected ? tokens.ink : tokens.surface,
												borderColor: selected ? tokens.ink : tokens.lineStrong,
											},
										}}
									>
										{dot && isXs && (
											<StoreLogo shopType={opt.value} size={18} decorative sx={{ ml: -0.5, mr: 0.75 }} />
										)}
										{dot && !isXs && (
											<Box
												component="span"
												aria-hidden="true"
												sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: dot, mr: 0.875 }}
											/>
										)}
										{opt.value === "" ? "All stores" : opt.label}
									</Button>
								);
							})}
						</Box>
					</Box>
				</Container>
			</Box>

			<Container maxWidth="lg" sx={{ px: { xs: 1.5, sm: 3 }, pt: { xs: 1, sm: 3 } }}>
				<Typography sx={{ display: { xs: "none", sm: "block" }, fontSize: { xs: 13, sm: 14 }, color: tokens.ink2, mb: { xs: 1.5, sm: 2 } }}>
					<Box component="strong" sx={{ color: tokens.ink, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
						{rowCount.toLocaleString("en-AU")}
					</Box>{" "}
					products
				</Typography>

				<Box sx={{ position: "relative" }}>
					{loading && (
						<LinearProgress
							sx={{ position: "absolute", left: 0, right: 0, top: -10, borderRadius: 1 }}
						/>
					)}
					{rows.length === 0 && !loading ? (
						<Box
							sx={{
								py: 8,
								textAlign: "center",
								color: "text.secondary",
							}}
						>
							<Typography variant="body1" sx={{ fontWeight: 600 }}>
								No products found
							</Typography>
							<Typography variant="body2">
								Try adjusting your filters.
							</Typography>
						</Box>
					) : (
						isXs ? (
							// Phones: staggered two columns. Cards alternate left/right in list order, each
							// column stacks at its own pace and the right one starts lower.
							<Box
								sx={{
									display: "grid",
									gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
									gap: 1,
									alignItems: "start",
								}}
							>
								{[0, 1].map((col) => (
									<Box
										key={col}
										sx={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, pt: col === 1 ? 3.5 : 0 }}
									>
										{rows.filter((_, idx) => idx % 2 === col).map(renderCard)}
									</Box>
								))}
							</Box>
						) : (
							<Box
								sx={{
									display: "grid",
									gridTemplateColumns: "repeat(auto-fill, minmax(224px, 1fr))",
									gap: 2.25,
								}}
							>
								{rows.map(renderCard)}
							</Box>
						)
					)}
				</Box>

				<Stack
					direction={{ xs: "column", sm: "row" }}
					spacing={{ xs: 1.5, sm: 2.5 }}
					sx={{ mt: 3 }}
					alignItems="center"
					justifyContent={{ xs: "center", sm: "flex-end" }}
				>
					<Pagination
						count={totalPages}
						page={paginationModel.page + 1}
						onChange={(_, page) =>
							setPaginationModel((prev) => ({
								...prev,
								page: page - 1,
							}))
						}
						color="primary"
						// Phones keep the 32px "medium" size so page numbers stay tappable,
						// and drop the sibling pages so the whole control fits on one line.
						size={isMdDown && !isXs ? "small" : "medium"}
						siblingCount={isXs ? 0 : 1}
					/>
					{/* Compact "Per page" picker instead of a full-width labelled field (BTS-161). */}
					<Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
						<Box component="span" id="page-size-label" sx={{ fontSize: 13, color: tokens.ink2 }}>
							Per page
						</Box>
						<Select
							labelId="page-size-label"
							size="small"
							value={String(paginationModel.pageSize)}
							onChange={(e) => {
								const nextSize = Number(e.target.value);
								setPaginationModel({ page: 0, pageSize: nextSize });
							}}
							sx={{
								height: 40,
								fontSize: 14,
								fontWeight: 600,
								"& .MuiSelect-select": { py: 0, pl: 1.5 },
							}}
						>
							{[10, 20, 50].map((opt) => (
								<MenuItem key={opt} value={String(opt)}>
									{opt}
								</MenuItem>
							))}
						</Select>
					</Box>
				</Stack>
			</Container>

			{compareKeyword && (
				<React.Suspense fallback={
					<Dialog open={compareOpen} onClose={() => setCompareOpen(false)} aria-label="Loading comparison">
						<DialogContent><CircularProgress aria-label="Loading prices" /></DialogContent>
					</Dialog>
				}>
					<CompareDialog
						open={compareOpen}
						keyword={compareKeyword}
						sourceShop={compareSourceShop}
						sourceProductId={compareSourceProductId}
						sourceProduct={compareSourceProduct}
						preferredTarget={compareTarget}
						lastUpdated={lastUpdated}
						onClose={() => setCompareOpen(false)}
					/>
				</React.Suspense>
			)}
			<SearchByDescriptionDialog
				open={aiSearchOpen}
				onClose={() => setAiSearchOpen(false)}
				onSelect={(productName) => {
					setSearch(productName);
					setAiSearchOpen(false);
				}}
				onQuotaUpdate={(remaining) => setAiSearchExhausted(remaining === 0)}
			/>
		</Box>
	);
}
