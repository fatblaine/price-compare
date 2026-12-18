using Microsoft.EntityFrameworkCore;
using PriceCompareCore.Services;
using PriceCompareData.CompiledModels;
using PriceCompareData.Data;
using PriceCompareWeb.Infrastructure;

namespace PriceCompareWeb.JobsLambda;

public static class CatalogueSavingsLambda
{
    public static async Task RunAsync()
    {
        var connection = Environment.GetEnvironmentVariable("ConnectionStrings__DefaultConnection")
            ?? throw new InvalidOperationException("Missing database connection string.");
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseNpgsql(DbConnectionStringNormalizer.ResolveRootCertificate(connection), postgres => postgres.CommandTimeout(90))
            .UseModel(AppDbContextModel.Instance).Options;
        await using var db = new AppDbContext(options);
        using var logs = LoggerFactory.Create(builder => builder.AddConsole());
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(13));
        await new CatalogueSavingsPublisher(db, TimeProvider.System, logs.CreateLogger<CatalogueSavingsPublisher>())
            .RefreshAsync(timeout.Token);
    }
}
