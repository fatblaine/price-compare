using System.Data;
using System.Diagnostics;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using PriceCompareCore.Utils;
using PriceCompareData.Common;
using PriceCompareData.Data;
using PriceCompareData.Entities.Catalogue;

namespace PriceCompareCore.Services;

public sealed class CatalogueSavingsPublisher(AppDbContext db, TimeProvider clock, ILogger<CatalogueSavingsPublisher> logger)
{
    public async Task<SavingsRefreshResult> RefreshAsync(CancellationToken ct = default)
    {
        var timer = Stopwatch.StartNew();
        await using var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
        var locked = await db.Database.SqlQueryRaw<bool>("SELECT pg_try_advisory_xact_lock(417, 1001) AS \"Value\"").SingleAsync(ct);
        if (!locked)
        {
            return new SavingsRefreshResult(null, 0, 0, "busy");
        }

        var now = clock.GetUtcNow().UtcDateTime;
        var version = await db.Database.SqlQueryRaw<long>(
            "SELECT COALESCE((SELECT version FROM catalogue_savings_refresh WHERE id = 1), 0) AS \"Value\"").SingleAsync(ct);
        var previous = await db.CatalogueSavingsSnapshots.AsNoTracking().OrderByDescending(row => row.Id).FirstOrDefaultAsync(ct);
        if (previous is not null && previous.ValidUntilUtc > now && previous.RequestVersion >= version)
        {
            return new SavingsRefreshResult(previous.Id, previous.Total, previous.RankedCount, "current");
        }

        var (entries, expires) = await CalculateAsync(now, ct);
        var rankedCount = entries.Count;
        if (rankedCount > 0)
        {
            var rankedIds = entries.Select(entry => entry.ProductId).ToHashSet();
            var ordinary = await CurrentProductCatalogue.Query(db).OrderByDescending(product => product.HasCrossShopMatch)
                .ThenBy(product => product.ProductId).Select(product => product.ProductId).ToListAsync(ct);
            entries.AddRange(ordinary.Where(id => !rankedIds.Contains(id)).Select(id => new CatalogueSavingsEntry { ProductId = id }));
        }

        var snapshot = new CatalogueSavingsSnapshot
        {
            CreatedAt = now, ValidUntilUtc = expires, RequestVersion = version,
            Total = entries.Count, RankedCount = rankedCount
        };
        db.CatalogueSavingsSnapshots.Add(snapshot);
        await db.SaveChangesAsync(ct);
        var position = 0;
        foreach (var batch in entries.Chunk(500))
        {
            foreach (var entry in batch)
            {
                entry.SnapshotId = snapshot.Id;
                entry.Position = ++position;
            }
            db.CatalogueSavingsEntries.AddRange(batch);
            await db.SaveChangesAsync(ct);
            db.ChangeTracker.Clear();
        }

        if (clock.GetUtcNow().UtcDateTime >= expires)
        {
            throw new InvalidOperationException("The quotes expired before the savings snapshot could be published.");
        }

        await transaction.CommitAsync(ct);
        logger.LogInformation("Published savings snapshot {Id}: {RankedCount} ranked, {Total} total, valid until {Expiry}, took {ElapsedMs} ms",
            snapshot.Id, rankedCount, snapshot.Total, expires, timer.ElapsedMilliseconds);
        try
        {
            var retention = now.AddHours(-48);
            await db.CatalogueSavingsSnapshots.Where(row => row.Id < snapshot.Id && row.CreatedAt < retention)
                .ExecuteDeleteAsync(ct);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "Could not prune older savings snapshots.");
        }

        return new SavingsRefreshResult(snapshot.Id, snapshot.Total, rankedCount, "published");
    }

    public async Task<SavingsPreview> PreviewAsync(CancellationToken ct = default)
    {
        var (entries, expires) = await CalculateAsync(clock.GetUtcNow().UtcDateTime, ct);
        return new SavingsPreview(entries.Count, expires, entries.Take(20).ToArray());
    }

    internal async Task<(List<CatalogueSavingsEntry> Entries, DateTime Expiry)> CalculateAsync(DateTime now, CancellationToken ct)
    {
        var today = SydneyClock.ToSydneyDate(now);
        var week = BasketPriceRules.WeekStart(today);
        var start = SydneyClock.StartOfDayUtc(week);
        var expires = SydneyClock.StartOfDayUtc(week.AddDays(7));
        var shelf = await db.PriceHistory.AsNoTracking().Where(price => price.ScrapedAt >= start && price.ScrapedAt <= now &&
            (price.ShopType == ShopType.COLES || price.ShopType == ShopType.WOOLWORTHS))
            .Select(price => price.ShopType).Distinct().ToListAsync(ct);
        var reader = new BasketPriceReader(db);
        var catalogueIds = await reader.CatalogueProductIds(today, now).ToArrayAsync(ct);
        if (!shelf.Contains(ShopType.COLES) || (!shelf.Contains(ShopType.WOOLWORTHS) && catalogueIds.Length == 0))
        {
            return ([], expires);
        }

        var current = CurrentProductCatalogue.Query(db);
        var relevantMatches = db.ProductMatches.AsNoTracking().Where(match => match.MatchType == "same_product");
        // If Woolworths has not refreshed, only products with a current catalogue link can supply its quote.
        if (!shelf.Contains(ShopType.WOOLWORTHS))
        {
            relevantMatches = relevantMatches.Where(match => catalogueIds.Contains(match.SourceProductId) ||
                catalogueIds.Contains(match.TargetProductId));
        }
        var matchedIds = relevantMatches.Select(match => match.SourceProductId)
            .Union(relevantMatches.Select(match => match.TargetProductId));
        var sourceIds = await current.Where(product => matchedIds.Contains(product.ProductId))
            .Select(product => product.ProductId).ToArrayAsync(ct);
        var candidates = sourceIds.Concat(catalogueIds).Distinct();

        var entries = new List<CatalogueSavingsEntry>();
        foreach (var batch in candidates.Chunk(50))
        {
            var quotes = await reader.LoadAsync(batch, BasketPriceReader.RecommendedTopN, now, useCurrentCatalogue: true, ct: ct);
            foreach (var prices in quotes.Values)
            {
                if (prices.MatchStatus != "same_product" || prices.Source is not { Price: decimal ownPrice } own ||
                    prices.Match is not { Price: decimal otherPrice } other || own.ShopType == other.ShopType)
                {
                    continue;
                }

                var ownCents = ToCents(ownPrice);
                var otherCents = ToCents(otherPrice);
                if (ownCents is null or <= 0 || otherCents is null || otherCents <= ownCents)
                {
                    continue;
                }

                if (own.ValidUntilUtc is DateTime ownEnd && ownEnd < expires) expires = ownEnd;
                if (other.ValidUntilUtc is DateTime peerEnd && peerEnd < expires) expires = peerEnd;
                entries.Add(new CatalogueSavingsEntry
                {
                    ProductId = own.ProductId, OtherProductId = other.ProductId, OtherShopType = other.ShopType,
                    OtherProductName = other.ProductName, OwnPriceCents = ownCents, OtherPriceCents = otherCents,
                    OwnCatalogueRegion = own.CatalogueRegion, OtherCatalogueRegion = other.CatalogueRegion
                });
            }
        }

        return (entries.OrderByDescending(entry => entry.OtherPriceCents - entry.OwnPriceCents)
            .ThenBy(entry => entry.ProductId).ToList(), expires);
    }

    private static int? ToCents(decimal price) => price is > 0 and <= 21_474_836.47m
        ? (int)decimal.Round(price * 100m, 0, MidpointRounding.AwayFromZero)
        : null;
}

public sealed record SavingsRefreshResult(long? SnapshotId, int Total, int Ranked, string Status);
public sealed record SavingsPreview(int Ranked, DateTime ValidUntilUtc, IReadOnlyList<CatalogueSavingsEntry> Sample);
