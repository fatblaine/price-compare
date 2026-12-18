using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using PriceCompareCore.Interfaces;
using PriceCompareData.Data;
using PriceCompareData.DTOs;
using PriceCompareData.Entities.Compare;

namespace PriceCompareCore.Services
{
    // Runs batch match jobs and stores results into productmatch table.
    public class MatchJobService : IMatchJobService
    {
        private readonly IServiceScopeFactory _scopeFactory;
        private readonly ILogger<MatchJobService> _logger;

        public MatchJobService(IServiceScopeFactory scopeFactory, ILogger<MatchJobService> logger)
        {
            _scopeFactory = scopeFactory;
            _logger = logger;
        }

        public async Task<Guid> StartAsync(MatchRunRequest request)
        {
            var jobId = request.ResumeJobId ?? Guid.NewGuid();

            using (var scope = _scopeFactory.CreateScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

                MatchJob? job = null;

                if (request.ResumeJobId.HasValue)
                {
                    job = await db.MatchJobs.FirstOrDefaultAsync(j => j.Id == request.ResumeJobId.Value);
                    if (job == null)
                    {
                        throw new InvalidOperationException($"Resume job not found: {request.ResumeJobId}");
                    }

                    if (request.SourceShop != job.SourceShop || request.TargetShop != job.TargetShop)
                    {
                        throw new InvalidOperationException("Resume job source/target does not match.");
                    }

                    job.Status = "queued";
                    request.Mode = job.Mode;
                    request.Since = job.Since;
                    request.UseLlm = job.UseLlm;
                    request.Limit = job.LimitNum;
                    request.TopN = job.TopN;
                    job.ErrorMessage = null;
                    job.UpdatedAt = DateTime.UtcNow;
                }
                else
                {
                    job = new MatchJob
                    {
                        Id = jobId,
                        SourceShop = request.SourceShop,
                        TargetShop = request.TargetShop,
                        Status = "queued",
                        Mode = string.IsNullOrWhiteSpace(request.Mode) ? "incremental" : request.Mode,
                        Since = request.Since,
                        UseLlm = request.UseLlm,
                        LimitNum = request.Limit,
                        TopN = request.TopN,
                        CreatedAt = DateTime.UtcNow,
                        UpdatedAt = DateTime.UtcNow
                    };

                    db.MatchJobs.Add(job);
                }

                await db.SaveChangesAsync();
            }

            // Fire-and-forget background processing.
            _ = Task.Run(() => RunJobAsync(jobId, request));

            return jobId;
        }

        public async Task<MatchJob?> GetAsync(Guid jobId)
        {
            using var scope = _scopeFactory.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            return await db.MatchJobs.AsNoTracking()
                .FirstOrDefaultAsync(j => j.Id == jobId);
        }

        private async Task RunJobAsync(Guid jobId, MatchRunRequest request)
        {
            using var scope = _scopeFactory.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var matcher = scope.ServiceProvider.GetRequiredService<IProductMatchingService>();
            var llm = scope.ServiceProvider.GetRequiredService<IMatchVerificationService>();

            var job = await db.MatchJobs.FirstOrDefaultAsync(j => j.Id == jobId);
            if (job == null)
            {
                return;
            }

            try
            {
                job.Status = "running";
                job.UpdatedAt = DateTime.UtcNow;
                await db.SaveChangesAsync();

                // Decide the time window for incremental mode.
                var mode = string.IsNullOrWhiteSpace(request.Mode) ? "incremental" : request.Mode.ToLowerInvariant();
                var since = request.Since;

                if (mode == "incremental" && since == null)
                {
                    // Default incremental window: last 7 days.
                    since = job.CreatedAt.AddDays(-7);
                    job.Since = since;
                }

                // Base query for source products.
                var baseQuery = db.Products.AsNoTracking()
                    .Where(p => p.ShopType == request.SourceShop);

                if (since.HasValue)
                {
                    baseQuery = baseQuery.Where(p => p.LastSeenAt >= since.Value);
                }

                // Total count (for progress display).
                var totalCount = await baseQuery.CountAsync();
                if (request.Limit > 0 && totalCount > request.Limit)
                {
                    totalCount = request.Limit;
                }

                job.Total = totalCount;
                job.UpdatedAt = DateTime.UtcNow;
                await db.SaveChangesAsync();

                IQueryable<Product> query = baseQuery
                    .OrderByDescending(p => p.LastSeenAt)
                    .ThenByDescending(p => p.ProductId);

                var remainingLimit = request.Limit;
                if (request.ResumeJobId.HasValue && job.Processed > 0)
                {
                    query = query.Skip(job.Processed);
                    if (remainingLimit > 0)
                    {
                        remainingLimit = Math.Max(remainingLimit - job.Processed, 0);
                    }
                }

                if (remainingLimit > 0)
                {
                    query = query.Take(remainingLimit);
                }
                else if (request.Limit > 0)
                {
                    job.Status = "completed";
                    job.UpdatedAt = DateTime.UtcNow;
                    await db.SaveChangesAsync();
                    return;
                }

                // Process in pages to avoid loading too many rows at once.
                const int pageSize = 200;
                var catalogueAsOf = DateTime.UtcNow;
                var targetUpdatedAt = await db.Products.Where(product => product.ShopType == request.TargetShop)
                    .MaxAsync(product => (DateTime?)product.LastSeenAt);
                if (targetUpdatedAt is null && totalCount > 0)
                {
                    throw new InvalidOperationException("The target shop has no products to match.");
                }

                for (var page = 0; ; page++)
                {
                    var batch = await query
                        .Skip(page * pageSize)
                        .Take(pageSize)
                        .ToListAsync();

                    if (batch.Count == 0)
                    {
                        break;
                    }

                    var batchSourceIds = batch.Select(s => s.ProductId).ToList();
                    var freshMatches = request.Force || request.UseLlm ? [] : await db.ProductMatches.AsNoTracking()
                        .Where(match => batchSourceIds.Contains(match.SourceProductId) &&
                            match.TargetShopType == request.TargetShop && match.Method == ProductMatchingService.RulesMethod &&
                            match.UpdatedAt >= targetUpdatedAt)
                        .Select(match => new { match.SourceProductId, match.MatchType, match.UpdatedAt })
                        .ToListAsync();
                    var freshBySource = freshMatches.ToLookup(match => match.SourceProductId);

                    var writes = new List<ProductMatch>();
                    var completeSources = new List<Guid>();
                    foreach (var source in batch)
                    {
                        var freshTypes = freshBySource[source.ProductId].Where(match => match.UpdatedAt >= source.LastSeenAt)
                            .Select(match => match.MatchType).ToHashSet();
                        if (freshTypes.Contains("same_product") && freshTypes.Contains("comparable"))
                        {
                            continue;
                        }

                        var candidates = await matcher.MatchCandidatesAsync(source, request.TargetShop, request.TopN);
                        var hasSame = candidates.Any(candidate => candidate.MatchType == "same_product");
                        if (request.UseLlm && !hasSame && candidates.Count > 0)
                        {
                            var decision = await llm.VerifyAsync(source, [candidates[0].Target]);
                            switch (decision)
                            {
                                case "no":
                                    candidates = candidates.Skip(1).ToArray();
                                    break;
                                case "comparable":
                                case "same_product":
                                    break;
                                default:
                                    // An unavailable or inconclusive review leaves the prior results published.
                                    job.Failed++;
                                    continue;
                            }
                        }

                        completeSources.Add(source.ProductId);
                        writes.AddRange(candidates.Select(candidate => new ProductMatch
                        {
                            Id = Guid.NewGuid(),
                            SourceProductId = source.ProductId,
                            TargetProductId = candidate.Target.ProductId,
                            Score = candidate.Score,
                            MatchType = candidate.MatchType,
                            SourceShopType = request.SourceShop,
                            TargetShopType = request.TargetShop
                        }));

                        if (hasSame) job.Matched++;
                        else if (candidates.Count > 0) job.Comparable++;
                    }

                    await using var transaction = await db.Database.BeginTransactionAsync();
                    if (completeSources.Count > 0)
                    {
                        await SaveMatchesAsync(db, request.TargetShop, completeSources.ToArray(), writes, catalogueAsOf);
                    }
                    job.Processed += batch.Count;
                    job.UpdatedAt = DateTime.UtcNow;
                    await db.SaveChangesAsync();
                    await transaction.CommitAsync();
                }

                job.Status = "completed";
                job.UpdatedAt = DateTime.UtcNow;
                await db.SaveChangesAsync();
            }
            catch (Exception ex)
            {
                await db.Entry(job).ReloadAsync();
                job.Status = "failed";
                job.ErrorMessage = ex.Message;
                job.UpdatedAt = DateTime.UtcNow;
                await db.SaveChangesAsync();

                _logger.LogError(ex, "Match job failed jobId={JobId}", jobId);
            }

            // Matches may have been written even if the job failed part-way, so refresh either way.
            await CrossShopMatchFlags.RefreshAllAsync(db, _logger);
            if (job.Processed > 0) await CatalogueSavingsRefresh.RequestAsync(db, _logger);
        }

        private static Task SaveMatchesAsync(AppDbContext db, int targetShop, Guid[] sourceIds,
            IReadOnlyCollection<ProductMatch> matches, DateTime now)
        {
            var data = JsonSerializer.Serialize(matches.Select(match => new
            {
                match.Id, match.SourceProductId, match.TargetProductId, match.SourceShopType, match.Score, match.MatchType
            }));
            var method = ProductMatchingService.RulesMethod;
            // Legacy comparable rows may contain unmarked manual edits. Only retire rows owned by this matcher.
            return db.Database.ExecuteSqlInterpolatedAsync($"""
                WITH candidates AS (
                    SELECT * FROM jsonb_to_recordset(CAST({data} AS jsonb)) AS candidate(
                        "Id" uuid, "SourceProductId" uuid, "TargetProductId" uuid, "SourceShopType" integer,
                        "Score" numeric, "MatchType" text)
                ), upserted AS (
                    INSERT INTO productmatch (id, sourceproductid, targetproductid, sourceshoptype, targetshoptype,
                                              score, matchtype, method, isconfirmed, createdat, updatedat)
                    SELECT "Id", "SourceProductId", "TargetProductId", "SourceShopType", {targetShop},
                           "Score", "MatchType", {method}, false, {now}, {now}
                    FROM candidates
                    ORDER BY "SourceProductId", "TargetProductId"
                    ON CONFLICT (sourceproductid, targetproductid) DO UPDATE
                    SET score = EXCLUDED.score, matchtype = EXCLUDED.matchtype, method = EXCLUDED.method,
                        updatedat = EXCLUDED.updatedat
                    WHERE NOT COALESCE(productmatch.isconfirmed, false)
                        AND productmatch.method IS DISTINCT FROM 'manual'
                        AND (productmatch.matchtype IS DISTINCT FROM 'comparable' OR productmatch.method = {method})
                        AND productmatch.updatedat <= EXCLUDED.updatedat
                    RETURNING id
                )
                DELETE FROM productmatch AS prior
                WHERE prior.sourceproductid = ANY({sourceIds}) AND prior.targetshoptype = {targetShop}
                    AND prior.method = {method} AND NOT COALESCE(prior.isconfirmed, false)
                    AND prior.updatedat <= {now}
                    AND NOT EXISTS (
                        SELECT 1 FROM candidates
                        WHERE "SourceProductId" = prior.sourceproductid AND "TargetProductId" = prior.targetproductid);
                """);
        }

        public async Task<MatchJobListResponse> SearchAsync(MatchJobQueryRequest request)
        {
            if (request == null)
            {
                throw new ArgumentNullException(nameof(request));
            }

            // Normalize pagination
            var page = request.Page < 1 ? 1 : request.Page;
            var pageSize = request.PageSize < 1 ? 1 : request.PageSize;
            pageSize = Math.Min(pageSize, 200);

            // Normalize sorting inputs.
            var sortBy = (request.SortBy ?? "updatedAt").Trim().ToLowerInvariant();
            var sortDir = (request.SortDir ?? "desc").Trim().ToLowerInvariant();

            if (sortBy != "updatedat" && sortBy != "createdat")
            {
                throw new ArgumentException("sortBy must be 'updatedAt' or 'createdAt'.");
            }

            if (sortDir != "asc" && sortDir != "desc")
            {
                throw new ArgumentException("sortDir must be 'asc' or 'desc'.");
            }

            var statusList = ParseStatusList(request.Status);

            using var scope = _scopeFactory.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            IQueryable<MatchJob> query = db.MatchJobs.AsNoTracking();

            if (statusList.Count > 0)
            {
                query = query.Where(j => statusList.Contains(j.Status));
            }

            var updatedFrom = NormalizeToUtc(request.UpdatedFrom);
            var updatedTo = NormalizeToUtc(request.UpdatedTo);

            if (request.UpdatedFrom.HasValue)
            {
                query = query.Where(j => j.UpdatedAt >= updatedFrom.Value);
            }

            if (request.UpdatedTo.HasValue)
            {
                query = query.Where(j => j.UpdatedAt <= updatedTo.Value);
            }

            var total = await query.CountAsync();

            // sorting
            if (sortBy == "createdat")
            {
                query = sortDir == "asc"
                    ? query.OrderBy(j => j.CreatedAt)
                    : query.OrderByDescending(j => j.CreatedAt);
            }
            else
            {
                query = sortDir == "asc"
                    ? query.OrderBy(j => j.UpdatedAt)
                    : query.OrderByDescending(j => j.UpdatedAt);
            }

            var items = await query
                .Skip((page - 1) * pageSize)
                .Take(pageSize)
                .Select(j => new MatchJobListItem
                {
                    Id = j.Id,
                    SourceShop = j.SourceShop,
                    TargetShop = j.TargetShop,
                    Status = j.Status,
                    Mode = j.Mode,
                    Since = j.Since,
                    Total = j.Total,
                    Processed = j.Processed,
                    Matched = j.Matched,
                    Comparable = j.Comparable,
                    Failed = j.Failed,
                    UseLlm = j.UseLlm,
                    LimitNum = j.LimitNum,
                    TopN = j.TopN,
                    ErrorMessage = j.ErrorMessage,
                    CreatedAt = j.CreatedAt,
                    UpdatedAt = j.UpdatedAt
                })
                .ToListAsync();

            return new MatchJobListResponse
            {
                Items = items,
                Total = total,
                Page = page,
                PageSize = pageSize
            };
        }

        private static List<string> ParseStatusList(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                return new List<string>();
            }

            // Normalize to lower-case and remove empty entries.
            return raw.Split(',', StringSplitOptions.RemoveEmptyEntries)
                .Select(s => s.Trim().ToLowerInvariant())
                .Where(s => s.Length > 0)
                .Distinct()
                .ToList();
        }

        // Normalize DateTime for PostgreSQL (timestamptz requires UTC).
        private static DateTime? NormalizeToUtc(DateTime? value)
        {
            if (!value.HasValue) return null;

            var dt = value.Value;
            if (dt.Kind == DateTimeKind.Utc) return dt;
            if (dt.Kind == DateTimeKind.Local) return dt.ToUniversalTime();

            // Treat Unspecified as local time, then convert to UTC.
            return DateTime.SpecifyKind(dt, DateTimeKind.Local).ToUniversalTime();
        }

    }
}
