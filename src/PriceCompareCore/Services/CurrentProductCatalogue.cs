using Microsoft.EntityFrameworkCore;
using PriceCompareData.Data;
using PriceCompareData.Entities.Compare;

namespace PriceCompareCore.Services;

internal static class CurrentProductCatalogue
{
    public static IQueryable<Product> Query(AppDbContext db)
    {
        var products = db.Products.AsNoTracking();
        var latest = products.Where(product => product.ShopType.HasValue)
            .GroupBy(product => product.ShopType)
            .Select(group => new { ShopType = group.Key, MaxAt = group.Max(product => product.LastSeenAt) });

        // Keep lastseenat on the left of the range comparison so the shop/date index is usable.
        return from product in products
               join shop in latest on product.ShopType equals shop.ShopType
               where product.LastSeenAt >= shop.MaxAt.Date
               select product;
    }
}
