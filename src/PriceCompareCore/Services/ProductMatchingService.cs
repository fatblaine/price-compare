using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;
using PriceCompareCore.Interfaces;
using PriceCompareData.Data;
using PriceCompareData.DTOs;
using PriceCompareData.Entities.Compare;

namespace PriceCompareCore.Services
{
    public class ProductMatchingService(AppDbContext db) : IProductMatchingService
    {
        public const string RulesMethod = "rules";
        private static readonly Regex Words = new(@"[\p{L}\p{N}]+", RegexOptions.Compiled);
        private static readonly HashSet<string> Units = new(StringComparer.Ordinal)
        {
            "g", "kg", "ml", "l", "each", "pack", "pk"
        };

        private int? _targetShop;
        private ILookup<string, MatchingProduct>? _byName;
        private ILookup<string, MatchingProduct>? _byTerm;

        public async Task<IReadOnlyList<ProductMatchCandidate>> MatchCandidatesAsync(Product source, int targetShop, int topN)
        {
            if (source.ShopType == targetShop)
            {
                return [];
            }

            if (_targetShop != targetShop)
            {
                var targets = await db.Products.AsNoTracking()
                    .Where(product => product.ShopType == targetShop)
                    .ToListAsync();
                if (targets.Count == 0)
                {
                    throw new InvalidOperationException("The target shop has no products to match.");
                }
                var indexed = targets.Select(product => new MatchingProduct(product)).ToArray();
                _byName = indexed.ToLookup(product => product.Name, StringComparer.Ordinal);
                _byTerm = indexed.SelectMany(product => product.Terms.Select(term => (term, product)))
                    .ToLookup(item => item.term, item => item.product, StringComparer.Ordinal);
                _targetShop = targetShop;
            }

            var item = new MatchingProduct(source);
            if (item.Name.Length == 0)
            {
                return [];
            }

            var same = _byName![item.Name].Where(target => IsSameProduct(item, target)).ToArray();
            var sameIds = same.Select(target => target.Product.ProductId).ToHashSet();
            var limit = Math.Clamp(topN, 1, 50);
            var alternatives = item.Terms.SelectMany(term => _byTerm![term])
                .DistinctBy(target => target.Product.ProductId)
                .Where(target => !sameIds.Contains(target.Product.ProductId))
                .Select(target => (Target: target, Score: ComparableScore(item, target)))
                .Where(candidate => candidate.Score >= 0.50m)
                .OrderByDescending(candidate => candidate.Score)
                .ThenByDescending(candidate => candidate.Target.Product.LastSeenAt)
                .ThenBy(candidate => candidate.Target.Product.ProductId)
                .Take(limit)
                .ToArray();

            var sameLimit = alternatives.Length > 0 && limit > 1 ? limit - 1 : limit;
            return same.OrderByDescending(target => target.Product.LastSeenAt)
                .ThenBy(target => target.Product.ProductId)
                .Take(sameLimit)
                .Select(target => Candidate(target, 0.95m, "same_product"))
                .Concat(alternatives.Select(candidate => Candidate(candidate.Target, candidate.Score, "comparable")))
                .Take(limit)
                .ToArray();
        }

        private static ProductMatchCandidate Candidate(MatchingProduct target, decimal score, string matchType) => new()
        {
            Target = target.Product,
            Score = score,
            Method = RulesMethod,
            MatchType = matchType
        };

        private static bool IsSameProduct(MatchingProduct source, MatchingProduct target) =>
            (source.Brand.Length == 0 || target.Brand.Length == 0 || source.Brand == target.Brand) &&
            (source.Product.PackageQty ?? 1) == (target.Product.PackageQty ?? 1) &&
            source.Size is { } sourceSize && target.Size is { } targetSize && sourceSize == targetSize;

        private static decimal ComparableScore(MatchingProduct source, MatchingProduct target)
        {
            var sourceCategory = source.Product.CategoryId;
            var targetCategory = target.Product.CategoryId;
            if ((sourceCategory.HasValue && targetCategory.HasValue && sourceCategory != targetCategory) ||
                (source.Product.PackageQty ?? 1) != (target.Product.PackageQty ?? 1) ||
                source.Size is not { } sourceSize || target.Size is not { } targetSize ||
                sourceSize.Unit != targetSize.Unit)
            {
                return 0;
            }

            var sizeDifference = Math.Abs(sourceSize.Value - targetSize.Value) / sourceSize.Value;
            var sharedTerms = source.Terms.Count(target.Terms.Contains);
            var similarity = (decimal)sharedTerms / (source.Terms.Count + target.Terms.Count - sharedTerms);
            var sameCategory = sourceCategory.HasValue && sourceCategory == targetCategory;
            if (sizeDifference > 0.40m || similarity < (sameCategory ? 0.60m : 0.75m) ||
                (sharedTerms < 2 && (!sameCategory || similarity < 1m)))
            {
                return 0;
            }

            return Math.Round(0.50m + 0.35m * similarity - 0.10m * sizeDifference, 4);
        }

        private static string[] Tokens(string? value) => Words.Matches(value?.ToLowerInvariant() ?? string.Empty)
            .Select(match => match.Value == "yogurt" ? "yoghurt" : match.Value)
            .ToArray();

        private sealed class MatchingProduct
        {
            public MatchingProduct(Product product)
            {
                Product = product;
                var name = Tokens(string.IsNullOrWhiteSpace(product.NormalizedName) ? product.Name : product.NormalizedName);
                var brand = Tokens(string.IsNullOrWhiteSpace(product.NormalizedBrand) ? product.Brand : product.NormalizedBrand);
                Name = string.Join(' ', name);
                Brand = string.Join(' ', brand);
                Terms = name.Except(brand).Where(term => !char.IsDigit(term[0]) && !Units.Contains(term)).ToHashSet();
                Size = GetSize(product);
            }

            public Product Product { get; }
            public string Name { get; }
            public string Brand { get; }
            public HashSet<string> Terms { get; }
            public (decimal Value, string Unit)? Size { get; }

            private static (decimal, string)? GetSize(Product product)
            {
                var standardUnit = product.SizeStandardUnit?.Trim().ToLowerInvariant();
                if (product.SizeStandardValue is > 0 && !string.IsNullOrEmpty(standardUnit))
                {
                    return (product.SizeStandardValue.Value, standardUnit);
                }

                var (value, unit, _) = IngestionService.StandardizeSize(product.SizeValue, product.SizeUnit);
                return value is > 0 && unit is not null ? (value.Value, unit) : null;
            }
        }
    }
}
