using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using PriceCompareData.Data;

namespace PriceCompareCore.Services;

public static class CatalogueSavingsRefresh
{
    internal const string RequestSql = """
        DO $$ BEGIN
          IF to_regclass('catalogue_savings_refresh') IS NOT NULL THEN
            INSERT INTO catalogue_savings_refresh (id, version) VALUES (1, 1)
            ON CONFLICT (id) DO UPDATE SET version = catalogue_savings_refresh.version + 1;
          END IF;
        END $$;
        """;

    public static async Task RequestAsync(AppDbContext db, ILogger logger, CancellationToken ct = default)
    {
        if (!db.Database.IsNpgsql()) return;
        try
        {
            await db.Database.ExecuteSqlRawAsync(RequestSql, ct);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "Could not request a savings ranking refresh.");
        }
    }
}
