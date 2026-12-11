using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;
using PriceCompareCore.Utils;
using PriceCompareData.Common;
using PriceCompareData.Entities.Compare;

namespace PriceCompareWeb.Controllers
{
    public partial class CompareCachedController
    {
        private async Task<Dictionary<string, BasketProductPrices>> LoadBasketPricesAsync(
            IReadOnlyCollection<Guid> sourceIds, int topN)
        {
            var now = _timeProvider.GetUtcNow().UtcDateTime;
            var weekStart = BasketPriceRules.WeekStart(SydneyClock.ToSydneyDate(now));
            var ranked = await LoadRankedMatchesAsync(sourceIds, topN, forBasket: true);
            var productIds = sourceIds.Concat(ranked.Values.SelectMany(matches => matches.Select(
                match => match.Reversed ? match.Match.SourceProductId : match.Match.TargetProductId)))
                .Distinct()
                .ToArray();
            var products = await _dbContext.Products.AsNoTracking()
                .Where(p => productIds.Contains(p.ProductId) &&
                    (p.ShopType == ShopType.COLES || p.ShopType == ShopType.WOOLWORTHS))
                .ToDictionaryAsync(p => p.ProductId);

            var names = products.Values.Select(p => p.Name).Distinct().ToArray();
            var ambiguous = await _dbContext.Products.AsNoTracking()
                .Where(p => names.Contains(p.Name) && (p.ShopType == ShopType.COLES || p.ShopType == ShopType.WOOLWORTHS))
                .GroupBy(p => new { p.Name, p.ShopType })
                .Where(group => group.Count() > 1)
                .Select(group => group.Key)
                .ToListAsync();
            var ambiguousKeys = ambiguous.Select(key => (key.Name, key.ShopType)).ToHashSet();
            var observations = await _dbContext.PriceHistory.AsNoTracking()
                .Where(p => p.Name != null && names.Contains(p.Name) &&
                    (p.ShopType == ShopType.COLES || p.ShopType == ShopType.WOOLWORTHS) && p.ScrapedAt <= now)
                .GroupBy(p => new { p.Name, p.ShopType })
                .Select(group => group.OrderByDescending(p => p.ScrapedAt).ThenByDescending(p => p.Id)
                    .Select(p => new { p.Name, p.ShopType, p.ScrapedAt, p.CurrentPrice, p.OfferType, p.PromoText }).First())
                .ToListAsync();
            var prices = observations.ToDictionary(p => (p.Name!, p.ShopType));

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
                    else if (observation.CurrentPrice <= 0 ||
                        observation.OfferType == OfferType.BUY_MORE_SAVE_MORE ||
                        BasketPriceRules.HasConditions(observation.PromoText) ||
                        BasketPriceRules.HasConditions(product.Name))
                    {
                        status = "unverified_unit_price";
                    }
                    else
                    {
                        status = "available";
                        price = observation.CurrentPrice;
                    }
                }

                return new BasketStorePrice(product.ProductId, product.ShopType!.Value, price, observedAt, status);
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
                if (ranked.TryGetValue(sourceId, out var candidates))
                {
                    foreach (var candidate in candidates)
                    {
                        var targetId = candidate.Reversed ? candidate.Match.SourceProductId : candidate.Match.TargetProductId;
                        if (!products.TryGetValue(targetId, out var target) ||
                            target.ShopType == source.ShopType || !HasSamePack(source, target))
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
                }

                results.Add(sourceId.ToString(), new BasketProductPrices(
                    PriceFor(source), match, match is null ? "no_verified_match" : MatchTypeSameProduct));
            }

            return results;
        }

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
    }

    public record BasketStorePrice(Guid ProductId, int ShopType, decimal? Price, DateTime? ObservedAt, string Status);

    public record BasketProductPrices(BasketStorePrice? Source, BasketStorePrice? Match, string MatchStatus);
}
