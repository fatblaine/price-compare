using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using PriceCompareCore.Services;
using PriceCompareCore.Services.Catalogue;
using PriceCompareData.Data;
using PriceCompareWeb.Controllers.Models;
using PriceCompareWeb.Services;
using Quartz;

[ApiController]
[Route("api/admin")]
[Authorize(Policy = "AdminOnly")]
public class AdminController : ControllerBase
{
    private readonly AppDbContext _db;
    private readonly AdminScheduleService _scheduleService;
    private readonly IScrapeImportSqlService _scrapeImportSqlService;

    public AdminController(
        AppDbContext db,
        AdminScheduleService scheduleService,
        IScrapeImportSqlService scrapeImportSqlService)
    {
        _db = db;
        _scheduleService = scheduleService;
        _scrapeImportSqlService = scrapeImportSqlService;
    }

    /// <summary>
    /// Cheapest possible probe of the AdminOnly policy: the frontend calls this on every
    /// login just to learn whether it is allowed through, so it must not touch the DB.
    /// </summary>
    [HttpGet("whoami")]
    public IActionResult WhoAmI()
    {
        return Ok(new AdminWhoAmIDto(true, User.FindFirstValue(ClaimTypes.Email)));
    }

    [HttpGet("schedules")]
    public async Task<IActionResult> GetSchedules([FromQuery] string? source = null, CancellationToken ct = default)
    {
        var result = await _scheduleService.GetSchedulesAsync(source, ct);
        return Ok(result);
    }

    [HttpGet("health")]
    public async Task<IActionResult> GetHealth([FromQuery] int rangeHours = 24, CancellationToken ct = default)
    {
        if (rangeHours <= 0) rangeHours = 24;
        if (rangeHours > 24 * 30) rangeHours = 24 * 30;

        var from = DateTime.UtcNow.AddHours(-rangeHours);
        var query = _db.JobRuns
            .Where(r => r.StartTime >= from);

        var total = await query.CountAsync(ct);
        var failed = await query.Where(r => r.Status == "fail").CountAsync(ct);

        var recentFailures = await query
            .Where(r => r.Status == "fail")
            .OrderByDescending(r => r.StartTime)
            .Take(5)
            .Select(r => new AdminFailureDto(
                r.JobName,
                r.Source,
                r.StartTime,
                r.ErrorMessage))
            .ToListAsync(ct);

        DateTime? lastFailureAtUtc = recentFailures.Count > 0
            ? recentFailures[0].StartTimeUtc
            : null;

        var dto = new AdminHealthDto(
            rangeHours,
            total,
            failed,
            total - failed,
            total == 0 ? 0 : (double)failed / total,
            lastFailureAtUtc,
            recentFailures);

        return Ok(dto);
    }

    [HttpPost("scrape-import/generate-sql")]
    public async Task<IActionResult> GenerateScrapeSql([FromBody] ScrapeImportSqlRequest request, CancellationToken ct = default)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.ExportDir))
        {
            return BadRequest("ExportDir is required.");
        }

        var result = await _scrapeImportSqlService.GenerateAsync(request, ct);
        return Ok(result);
    }

    [HttpPost("scrape-import/generate-all-sql")]
    public async Task<IActionResult> GenerateAllScrapeSql(
        [FromQuery] bool skipExisting = true, CancellationToken ct = default)
    {
        var result = await _scrapeImportSqlService.GenerateAllAsync(skipExisting, ct);
        return Ok(result);
    }

    [HttpPost("pricehistory/cleanup")]
    public async Task<IActionResult> CleanPriceHistory(CancellationToken ct = default)
    {
        var threshold = new DateTime(DateTime.UtcNow.Year, DateTime.UtcNow.Month, 1, 0, 0, 0, DateTimeKind.Utc)
            .AddMonths(-2);
        var deleted = await _db.PriceHistory
            .Where(p => p.ScrapedAt < threshold)
            .ExecuteDeleteAsync(ct);
        return Ok(new { deleted });
    }

    [HttpGet("schedules/{jobName}/runs")]
    public async Task<IActionResult> GetRuns(
        string jobName,
        [FromQuery] string source,
        [FromQuery] int limit = 50,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(source))
        {
            return BadRequest("Query parameter 'source' is required.");
        }

        if (limit <= 0) limit = 50;
        if (limit > 500) limit = 500;

        var runs = await _db.JobRuns
            .Where(r => r.JobName == jobName && r.Source == source)
            .OrderByDescending(r => r.StartTime)
            .Take(limit)
            .Select(r => new JobRunDto(
                r.Id,
                r.ScheduledTime,
                r.StartTime,
                r.EndTime,
                r.Status,
                r.DurationMs,
                r.ErrorMessage,
                r.RequestId,
                r.Environment))
            .ToListAsync(ct);

        return Ok(runs);
    }

    [HttpGet("schedules/{jobName}/stats")]
    public async Task<IActionResult> GetStats(
        string jobName,
        [FromQuery] string source,
        [FromQuery] int rangeHours = 24,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(source))
        {
            return BadRequest("Query parameter 'source' is required.");
        }

        if (rangeHours <= 0) rangeHours = 24;
        if (rangeHours > 24 * 30) rangeHours = 24 * 30;

        var from = DateTime.UtcNow.AddHours(-rangeHours);
        var query = _db.JobRuns
            .Where(r => r.JobName == jobName && r.Source == source && r.StartTime >= from);

        var total = await query.CountAsync(ct);
        var failed = await query.Where(r => r.Status == "fail").CountAsync(ct);
        var avgDuration = await query.AverageAsync(r => (double?)r.DurationMs, ct) ?? 0;

        var stats = new JobRunStatsDto(
            jobName,
            source,
            rangeHours,
            total,
            failed,
            total - failed,
            total == 0 ? 0 : (double)failed / total,
            (int)Math.Round(avgDuration));

        return Ok(stats);
    }

    /// <summary>
    /// Semi-manual Coles run: triggers every Coles category job now, so the operator controls when a run
    /// starts (after launching and warming the attached Chrome) instead of waiting for the weekly cron.
    /// Quartz only runs where scraping is enabled, so this returns 503 on the API Lambda.
    /// </summary>
    [HttpPost("scrape/coles/run-all")]
    public async Task<IActionResult> RunAllColes(CancellationToken ct = default)
    {
        var schedulerFactory = HttpContext.RequestServices.GetService<ISchedulerFactory>();
        if (schedulerFactory == null)
        {
            return StatusCode(503, new { error = "Quartz scheduling is not enabled on this instance." });
        }

        var scheduler = await schedulerFactory.GetScheduler(ct);
        var triggered = new List<string>();
        foreach (var category in ColesCategories.All)
        {
            var jobKey = new JobKey(category.JobName);
            if (await scheduler.CheckExists(jobKey, ct))
            {
                await scheduler.TriggerJob(jobKey, ct);
                triggered.Add(category.JobName);
            }
        }

        return Ok(new { triggered = triggered.Count, jobs = triggered });
    }

    /// <summary>
    /// Fetch the next weekly catalogue by default, or the active weekly catalogue with period=current.
    /// Takes 1–3 minutes (one detail request per item), longer than API Gateway allows, so use it on a
    /// local backend; production runs the price-catalogue Lambda on its schedule.
    /// </summary>
    [HttpPost("catalogue/fetch")]
    public async Task<IActionResult> FetchCatalogue(
        [FromQuery] int shop,
        [FromServices] ICatalogueFetchService catalogueFetchService,
        CancellationToken ct = default,
        [FromQuery] string period = "next")
    {
        if (shop is not (0 or 1))
        {
            return BadRequest("shop must be 0 (Coles) or 1 (Woolworths).");
        }

        return period?.Trim().ToLowerInvariant() switch
        {
            "next" => Ok(await catalogueFetchService.RunAsync(shop, failIfNotPublished: false, ct)),
            "current" => Ok(await catalogueFetchService.RunCurrentAsync(shop, ct)),
            _ => BadRequest("period must be next or current."),
        };
    }

    [HttpPost("catalogue/savings/refresh")]
    public async Task<IActionResult> RefreshCatalogueSavings([FromServices] CatalogueSavingsPublisher publisher,
        [FromServices] ILogger<AdminController> logger, [FromQuery] bool preview = false, CancellationToken ct = default)
    {
        if (preview) return Ok(await publisher.PreviewAsync(ct));

        await CatalogueSavingsRefresh.RequestAsync(_db, logger, ct);
        return Ok(await publisher.RefreshAsync(ct));
    }

    /// <summary>BTS-163: latest stored catalogue per shop with item and match counts.</summary>
    [HttpGet("catalogue/status")]
    public async Task<IActionResult> GetCatalogueStatus(CancellationToken ct = default)
    {
        var latest = await _db.CatalogueSpecials.AsNoTracking()
            .GroupBy(c => c.ShopType)
            .Select(g => new
            {
                ShopType = g.Key,
                SaleId = g.OrderByDescending(c => c.ValidFrom).ThenByDescending(c => c.SaleId).Select(c => c.SaleId).First(),
            })
            .ToListAsync(ct);

        var result = new List<CatalogueStatusDto>();
        foreach (var shop in latest.OrderBy(l => l.ShopType))
        {
            var items = _db.CatalogueSpecials.AsNoTracking()
                .Where(c => c.ShopType == shop.ShopType && c.SaleId == shop.SaleId);
            var skus = _db.CatalogueSpecialSkus.AsNoTracking()
                .Where(k => k.ShopType == shop.ShopType && k.SaleId == shop.SaleId);

            var first = await items.OrderByDescending(c => c.ScrapedAt).FirstAsync(ct);
            result.Add(new CatalogueStatusDto(
                shop.ShopType,
                shop.SaleId,
                first.Region,
                first.ValidFrom,
                first.ValidTo,
                first.ScrapedAt,
                await items.CountAsync(ct),
                await skus.Select(k => k.ItemId).Distinct().CountAsync(ct),
                await skus.CountAsync(ct),
                await skus.CountAsync(k => k.ProductId != null, ct),
                await skus.Where(k => k.ProductId != null).Select(k => k.ItemId).Distinct().CountAsync(ct)));
        }

        return Ok(result);
    }
}

public record CatalogueStatusDto(
    int ShopType,
    int SaleId,
    string Region,
    DateOnly ValidFrom,
    DateOnly ValidTo,
    DateTime LastScrapedAt,
    int Items,
    int ItemsWithSku,
    int Skus,
    int SkusMatched,
    int ItemsMatched);

public record JobRunDto(
    long Id,
    DateTime? ScheduledTime,
    DateTime StartTime,
    DateTime? EndTime,
    string Status,
    int? DurationMs,
    string? ErrorMessage,
    string? RequestId,
    string? Environment);

public record JobRunStatsDto(
    string JobName,
    string Source,
    int RangeHours,
    int TotalRuns,
    int FailedRuns,
    int SuccessRuns,
    double FailureRate,
    int AverageDurationMs);
