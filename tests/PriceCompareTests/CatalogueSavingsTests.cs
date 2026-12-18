using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using PriceCompareCore.Services;
using PriceCompareData.Common;
using PriceCompareData.Data;
using PriceCompareData.Entities.Catalogue;
using PriceCompareData.Entities.Compare;
using PriceCompareData.Entities.History;

namespace PriceCompareTests;

public class CatalogueSavingsTests
{
    internal static readonly DateTime Now = new(2026, 12, 17, 0, 0, 0, DateTimeKind.Utc);
    internal static readonly DateTime OfferExpiry = new(2026, 12, 18, 13, 0, 0, DateTimeKind.Utc);

    [Fact]
    public async Task PreviewRanksOnlyVerifiedPositiveSavingsAndLeavesBasketQuotesIntact()
    {
        await using var db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString()).Options);
        var (cheapest, next) = await SeedAsync(db);
        var clock = new RankingTestClock(Now);
        var publisher = new CatalogueSavingsPublisher(db, clock, NullLogger<CatalogueSavingsPublisher>.Instance);

        var preview = await publisher.PreviewAsync();

        Assert.Equal(2, preview.Ranked);
        Assert.Equal(OfferExpiry, preview.ValidUntilUtc);
        Assert.Equal(new[] { cheapest, next }, preview.Sample.Select(entry => entry.ProductId));
        Assert.Equal(new[] { 1600, 350 }, preview.Sample.Select(entry => entry.OtherPriceCents!.Value - entry.OwnPriceCents!.Value));
        Assert.All(preview.Sample, entry => Assert.Equal("NSW", entry.OwnCatalogueRegion));

        var basket = await new BasketPriceReader(db).LoadAsync([cheapest], 20, Now);
        Assert.Equal("stale_price", basket[cheapest.ToString()].Source!.Status);
        Assert.Null(basket[cheapest.ToString()].Source!.Price);

        clock.Now = OfferExpiry;
        Assert.Equal(0, (await publisher.PreviewAsync()).Ranked);
    }

    internal static async Task<(Guid Cheapest, Guid Next)> SeedAsync(AppDbContext db)
    {
        var cheapest = AddPair(db, "Shampoo", 32m, 16m);
        var next = AddPair(db, "Body wash", 9m, 5.50m);
        AddPair(db, "Soap", 8m, 8m);
        AddPair(db, "Conditioner", 20m, 2m, promo: "2 for $4");
        AddPair(db, "Moisturiser", 20m, 4m, skuOverride: "unrelated");
        await db.SaveChangesAsync();
        return (cheapest, next);
    }

    private static Guid AddPair(AppDbContext db, string name, decimal colesPrice, decimal cataloguePrice,
        string? promo = null, string? skuOverride = null)
    {
        var coles = new Product
        {
            ProductId = Guid.NewGuid(), Name = $"{name} by Coles", ShopType = ShopType.COLES,
            SizeValue = 1m, SizeUnit = "L", LastSeenAt = Now
        };
        var woolworths = new Product
        {
            ProductId = Guid.NewGuid(), Name = $"{name} by Woolworths", ShopType = ShopType.WOOLWORTHS,
            SizeValue = 1m, SizeUnit = "L", Stockcode = name, LastSeenAt = Now.AddDays(-7)
        };
        db.Products.AddRange(coles, woolworths);
        db.ProductMatches.Add(new ProductMatch
        {
            Id = Guid.NewGuid(), SourceProductId = coles.ProductId, TargetProductId = woolworths.ProductId,
            SourceShopType = ShopType.COLES, TargetShopType = ShopType.WOOLWORTHS, MatchType = "same_product",
            Method = "test", Score = 0.99m, CreatedAt = Now, UpdatedAt = Now
        });
        db.PriceHistory.AddRange(new PriceHistory
        {
            Name = coles.Name, ShopType = ShopType.COLES, CurrentPrice = colesPrice, ImageUrl = "", ScrapedAt = Now
        }, new PriceHistory
        {
            Name = woolworths.Name, ShopType = ShopType.WOOLWORTHS, CurrentPrice = 1m, ImageUrl = "", ScrapedAt = Now.AddDays(-7)
        });
        db.CatalogueSpecials.Add(new CatalogueSpecial
        {
            ShopType = ShopType.WOOLWORTHS, SaleId = 1, ItemId = name, Region = "NSW", Name = name, PriceUnit = "each",
            Price = cataloguePrice, PromoText = promo, ValidFrom = new DateOnly(2026, 12, 16),
            ValidTo = new DateOnly(2026, 12, 18), ScrapedAt = Now
        });
        db.CatalogueSpecialSkus.Add(new CatalogueSpecialSku
        {
            ShopType = ShopType.WOOLWORTHS, SaleId = 1, ItemId = name, Sku = skuOverride ?? name, ProductId = woolworths.ProductId
        });
        return woolworths.ProductId;
    }

    internal sealed class RankingTestClock(DateTime now) : TimeProvider
    {
        public DateTime Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => new(Now);
    }
}
