using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;
using PriceCompareCore.Utils;
using PriceCompareData.Common;
using PriceCompareData.Data;
using PriceCompareData.Entities.Catalogue;
using PriceCompareData.Entities.Compare;

namespace PriceCompareCore.Services;

public sealed class BasketPriceReader(AppDbContext db)
{
    public const int RecommendedTopN = 20;

    public async Task<Dictionary<string, BasketProductPrices>> LoadAsync(IReadOnlyCollection<Guid> sourceIds,
        int topN, DateTime now, bool useCurrentCatalogue = false, CancellationToken ct = default)
    {
        var today = SydneyClock.ToSydneyDate(now);
        var weekStart = BasketPriceRules.WeekStart(today);
        var matches = db.ProductMatches.AsNoTracking().Where(match => match.MatchType == "same_product");
        var forward = await matches.Where(match => sourceIds.Contains(match.SourceProductId)).ToListAsync(ct);
        var reverse = await matches.Where(match => sourceIds.Contains(match.TargetProductId)).ToListAsync(ct);
        var forwardBySource = forward.ToLookup(match => match.SourceProductId);
        var reverseBySource = reverse.ToLookup(match => match.TargetProductId);
        var targets = sourceIds.ToDictionary(id => id, id =>
            Order(forwardBySource[id], topN).Select(match => match.TargetProductId)
                .Concat(Order(reverseBySource[id], topN).Select(match => match.SourceProductId)).Distinct().ToArray());
        var productIds = sourceIds.Concat(targets.Values.SelectMany(ids => ids)).Distinct().ToArray();
        var products = await db.Products.AsNoTracking().Where(product => productIds.Contains(product.ProductId) &&
            (product.ShopType == ShopType.COLES || product.ShopType == ShopType.WOOLWORTHS))
            .ToDictionaryAsync(product => product.ProductId, ct);

        var names = products.Values.Select(product => product.Name).Distinct().ToArray();
        var ambiguous = await db.Products.AsNoTracking()
            .Where(product => names.Contains(product.Name) && (product.ShopType == ShopType.COLES || product.ShopType == ShopType.WOOLWORTHS))
            .GroupBy(product => new { product.Name, product.ShopType })
            .Where(group => group.Count() > 1).Select(group => group.Key).ToListAsync(ct);
        var ambiguousKeys = ambiguous.Select(key => (key.Name, key.ShopType)).ToHashSet();
        var history = db.PriceHistory.AsNoTracking()
            .Where(price => price.Name != null && names.Contains(price.Name) &&
                (price.ShopType == ShopType.COLES || price.ShopType == ShopType.WOOLWORTHS) && price.ScrapedAt <= now);
        if (useCurrentCatalogue)
        {
            var weekStartUtc = SydneyClock.StartOfDayUtc(weekStart);
            history = history.Where(price => price.ScrapedAt >= weekStartUtc);
        }
        var observations = await history
            .GroupBy(price => new { price.Name, price.ShopType })
            .Select(group => group.OrderByDescending(price => price.ScrapedAt).ThenByDescending(price => price.Id)
                .Select(price => new { price.Name, price.ShopType, price.ScrapedAt, price.CurrentPrice, price.OfferType, price.PromoText }).First())
            .ToListAsync(ct);
        var prices = observations.ToDictionary(price => (price.Name!, price.ShopType));
        var catalogue = useCurrentCatalogue ? await LoadCatalogueAsync(productIds, today, now, ct) : [];

        BasketStorePrice PriceFor(Product product)
        {
            var key = (product.Name, product.ShopType);
            string status;
            decimal? price = null;
            DateTime? observedAt = null;
            if (ambiguousKeys.Contains(key))
            {
                status = "ambiguous_product";
            }
            else if (!prices.TryGetValue(key, out var observation))
            {
                status = "missing_price";
            }
            else
            {
                observedAt = DateTime.SpecifyKind(observation.ScrapedAt, DateTimeKind.Utc);
                if (SydneyClock.ToSydneyDate(observation.ScrapedAt) < weekStart)
                {
                    status = "stale_price";
                }
                else if (observation.CurrentPrice <= 0 || observation.OfferType == OfferType.BUY_MORE_SAVE_MORE ||
                    BasketPriceRules.HasConditions(observation.PromoText) || BasketPriceRules.HasConditions(product.Name))
                {
                    status = "unverified_unit_price";
                }
                else
                {
                    status = "available";
                    price = observation.CurrentPrice;
                }
            }

            return (status is "missing_price" or "stale_price" or "ambiguous_product") &&
                catalogue.TryGetValue(product.ProductId, out var offer)
                ? offer
                : new BasketStorePrice(product.ProductId, product.ShopType!.Value, price, observedAt, status)
                {
                    ProductName = product.Name
                };
        }

        var results = new Dictionary<string, BasketProductPrices>(sourceIds.Count);
        foreach (var sourceId in sourceIds)
        {
            if (!products.TryGetValue(sourceId, out var source))
            {
                results.Add(sourceId.ToString(), new BasketProductPrices(null, null, "missing_product"));
                continue;
            }

            BasketStorePrice? match = null;
            foreach (var targetId in targets[sourceId])
            {
                if (!products.TryGetValue(targetId, out var target) || source.ShopType == target.ShopType ||
                    !HasSamePack(source, target))
                {
                    continue;
                }

                var targetPrice = PriceFor(target);
                match ??= targetPrice;
                if (targetPrice.Price is not null)
                {
                    match = targetPrice;
                    break;
                }
            }

            results.Add(sourceId.ToString(), new BasketProductPrices(PriceFor(source), match,
                match is null ? "no_verified_match" : "same_product"));
        }

        return results;
    }

    internal IQueryable<Guid> CatalogueProductIds(DateOnly today, DateTime now) =>
        CatalogueOffers(today, now).Select(offer => offer.ProductId).Distinct();

    private IQueryable<CatalogueQuote> CatalogueOffers(DateOnly today, DateTime now) =>
        from link in db.CatalogueSpecialSkus.AsNoTracking()
        join offer in db.CatalogueSpecials.AsNoTracking()
            on new { link.ShopType, link.SaleId, link.ItemId } equals new { offer.ShopType, offer.SaleId, offer.ItemId }
        join product in db.Products.AsNoTracking() on link.ProductId equals (Guid?)product.ProductId
        where link.ShopType == ShopType.WOOLWORTHS && product.ShopType == ShopType.WOOLWORTHS && link.Sku != "" &&
              link.Sku == product.Stockcode && offer.ValidFrom <= today && offer.ValidTo >= today &&
              offer.ScrapedAt <= now && offer.Price > 0
        select new CatalogueQuote
        {
            ProductId = product.ProductId,
            ProductName = product.Name,
            Offer = offer
        };

    private async Task<Dictionary<Guid, BasketStorePrice>> LoadCatalogueAsync(Guid[] ids, DateOnly today, DateTime now,
        CancellationToken ct)
    {
        var offers = await CatalogueOffers(today, now).Where(offer => ids.Contains(offer.ProductId)).ToListAsync(ct);
        return offers.Where(row => BasketPriceRules.IsSinglePackUnit(row.Offer.PriceUnit) &&
                !BasketPriceRules.HasConditions(row.Offer.Name) && !BasketPriceRules.HasConditions(row.Offer.PromoText) &&
                !BasketPriceRules.HasConditions(row.ProductName))
            .GroupBy(row => row.ProductId)
            .ToDictionary(group => group.Key, group =>
            {
                var best = group.OrderBy(row => row.Offer.Price).ThenByDescending(row => row.Offer.ScrapedAt)
                    .ThenBy(row => row.Offer.Id).First();
                var offer = best.Offer;
                return new BasketStorePrice(group.Key, ShopType.WOOLWORTHS, offer.Price,
                    DateTime.SpecifyKind(offer.ScrapedAt, DateTimeKind.Utc), "available")
                {
                    CatalogueRegion = offer.Region,
                    ProductName = best.ProductName,
                    ValidUntilUtc = SydneyClock.StartOfDayUtc(offer.ValidTo.AddDays(1))
                };
            });
    }

    private static IEnumerable<ProductMatch> Order(IEnumerable<ProductMatch> matches, int topN) => matches
        .OrderByDescending(match => match.Score).ThenByDescending(match => match.UpdatedAt).ThenBy(match => match.Id).Take(topN);

    private static bool HasSamePack(Product source, Product target)
    {
        if ((source.PackageQty ?? 1) != (target.PackageQty ?? 1))
        {
            return false;
        }

        if (source.SizeStandardValue is > 0 && target.SizeStandardValue is > 0)
        {
            return source.SizeStandardValue == target.SizeStandardValue &&
                SameKnownUnit(source.SizeStandardUnit, target.SizeStandardUnit);
        }

        if (source.SizeValue is > 0 || target.SizeValue is > 0)
        {
            return source.SizeValue is > 0 && source.SizeValue == target.SizeValue &&
                SameKnownUnit(source.SizeUnit, target.SizeUnit);
        }

        return source.PackageQty is > 0 && target.PackageQty is > 0;
    }

    private static bool SameKnownUnit(string? first, string? second) =>
        !string.IsNullOrWhiteSpace(first) && string.Equals(first.Trim(), second?.Trim(), StringComparison.OrdinalIgnoreCase);

    private sealed class CatalogueQuote
    {
        public Guid ProductId { get; init; }
        public string ProductName { get; init; } = null!;
        public CatalogueSpecial Offer { get; init; } = null!;
    }
}

public record BasketStorePrice(Guid ProductId, int ShopType, decimal? Price, DateTime? ObservedAt, string Status)
{
    [JsonIgnore]
    public string? ProductName { get; init; }

    [JsonIgnore]
    public string? CatalogueRegion { get; init; }

    [JsonIgnore]
    public DateTime? ValidUntilUtc { get; init; }
}

public record BasketProductPrices(BasketStorePrice? Source, BasketStorePrice? Match, string MatchStatus);
