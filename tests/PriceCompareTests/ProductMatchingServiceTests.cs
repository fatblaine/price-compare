using Microsoft.EntityFrameworkCore;
using PriceCompareCore.Services;
using PriceCompareData.Common;
using PriceCompareData.Data;
using PriceCompareData.Entities.Compare;

namespace PriceCompareTests;

public class ProductMatchingServiceTests
{
    [Fact]
    public async Task FindsAComparableProductEvenWhenItFindsTheSameProduct()
    {
        await using var db = CreateDb();
        var source = Yoghurt("Farm Greek yoghurt plain", "Farm", ShopType.COLES);
        var same = Yoghurt("Farm Greek yoghurt plain", "Farm", ShopType.WOOLWORTHS);
        var alternative = Yoghurt("Market Greek yogurt plain", "Market", ShopType.WOOLWORTHS);
        var otherFlavour = Yoghurt("Market Greek yoghurt strawberry", "Market", ShopType.WOOLWORTHS);
        var otherCategory = Yoghurt("Greek yoghurt plain sauce", "Market", ShopType.WOOLWORTHS);
        otherCategory.CategoryId = 11;
        var sameShop = Yoghurt("Other Greek yoghurt plain", "Other", ShopType.COLES);
        var duplicate = Yoghurt(same.Name, same.Brand!, ShopType.WOOLWORTHS);
        same.LastSeenAt = DateTime.UtcNow;
        db.Products.AddRange(same, duplicate, alternative, otherFlavour, otherCategory, sameShop);
        await db.SaveChangesAsync();

        var matches = await new ProductMatchingService(db).MatchCandidatesAsync(source, ShopType.WOOLWORTHS, 2);

        Assert.Collection(matches,
            match =>
            {
                Assert.Equal(same.ProductId, match.Target.ProductId);
                Assert.Equal("same_product", match.MatchType);
            },
            match =>
            {
                Assert.Equal(alternative.ProductId, match.Target.ProductId);
                Assert.Equal("comparable", match.MatchType);
            });
    }

    [Fact]
    public async Task SameNameWithUnknownSizeOrDifferentPackDoesNotEnterSameProductComparison()
    {
        await using var db = CreateDb();
        var source = Yoghurt("Farm Greek yoghurt plain", "Farm", ShopType.COLES);
        var pack = Yoghurt(source.Name, source.Brand!, ShopType.WOOLWORTHS);
        pack.PackageQty = 2;
        var unknownSize = Yoghurt(source.Name, source.Brand!, ShopType.WOOLWORTHS);
        unknownSize.SizeValue = null;
        var otherSize = Yoghurt(source.Name, source.Brand!, ShopType.WOOLWORTHS);
        otherSize.SizeValue = 600;
        var equivalentUnit = Yoghurt(source.Name, source.Brand!, ShopType.WOOLWORTHS);
        equivalentUnit.SizeValue = 0.5m;
        equivalentUnit.SizeUnit = "kg";
        db.Products.AddRange(pack, unknownSize, otherSize, equivalentUnit);
        await db.SaveChangesAsync();

        var matches = await new ProductMatchingService(db).MatchCandidatesAsync(source, ShopType.WOOLWORTHS, 20);

        Assert.Equal(equivalentUnit.ProductId, Assert.Single(matches, match => match.MatchType == "same_product").Target.ProductId);
        Assert.Equal(otherSize.ProductId, Assert.Single(matches, match => match.MatchType == "comparable").Target.ProductId);
    }

    private static AppDbContext CreateDb() => new(new DbContextOptionsBuilder<AppDbContext>()
        .UseInMemoryDatabase(Guid.NewGuid().ToString()).Options);

    private static Product Yoghurt(string name, string brand, int shop) => new()
    {
        Name = name,
        Brand = brand,
        ShopType = shop,
        CategoryId = 10,
        SizeValue = 500,
        SizeUnit = "g",
        PackageQty = 1
    };
}
