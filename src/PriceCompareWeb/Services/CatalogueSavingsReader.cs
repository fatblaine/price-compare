using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Distributed;
using PriceCompareData.Data;
using PriceCompareData.Entities.Catalogue;
using PriceCompareData.Entities.Compare;

namespace PriceCompareWeb.Services;

public sealed class CatalogueSavingsReader(AppDbContext db, IDistributedCache cache, IConfiguration configuration,
    TimeProvider clock, ILogger<CatalogueSavingsReader> logger)
{
    private const string CacheKey = "catalogue-savings:active:v1";
    public bool Enabled => configuration.GetValue<bool>("CatalogueSavings:Enabled");

    public bool IsValid(CatalogueSavingsSnapshot snapshot) => snapshot.ValidUntilUtc > clock.GetUtcNow().UtcDateTime;

    public async Task<CatalogueSavingsSnapshot?> GetActiveAsync(CancellationToken ct)
    {
        if (!Enabled) return null;

        try
        {
            var cached = await cache.GetStringAsync(CacheKey, ct);
            if (cached == "none") return null;
            if (cached is not null && JsonSerializer.Deserialize<CatalogueSavingsSnapshot>(cached) is { } value && IsValid(value))
                return value;
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogDebug(exception, "Could not read the cached savings version.");
        }

        CatalogueSavingsSnapshot? snapshot;
        try
        {
            var newest = await db.CatalogueSavingsSnapshots.AsNoTracking().OrderByDescending(row => row.Id).FirstOrDefaultAsync(ct);
            snapshot = newest is { RankedCount: > 0 } && IsValid(newest) ? newest : null;
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "Savings ranking is unavailable; showing the ordinary catalogue.");
            snapshot = null;
        }

        try
        {
            await cache.SetStringAsync(CacheKey, snapshot is null ? "none" : JsonSerializer.Serialize(snapshot),
                new DistributedCacheEntryOptions { AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(30) }, ct);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogDebug(exception, "Could not cache the savings version.");
        }

        return snapshot;
    }

    public async Task<List<SavingsPageRow>> ReadPageAsync(CatalogueSavingsSnapshot snapshot, int page, int pageSize, CancellationToken ct)
    {
        var offset = ((long)page - 1) * pageSize;
        if (offset >= snapshot.Total) return [];

        return await (from entry in db.CatalogueSavingsEntries.AsNoTracking()
                      join product in db.Products.AsNoTracking() on entry.ProductId equals product.ProductId
                      where entry.SnapshotId == snapshot.Id && entry.Position > (int)offset &&
                            entry.Position <= Math.Min(offset + pageSize, snapshot.Total)
                      orderby entry.Position
                      select new SavingsPageRow(product, entry)).ToListAsync(ct);
    }
}

public sealed record SavingsPageRow(Product Product, CatalogueSavingsEntry? Entry);
