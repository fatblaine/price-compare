using System;
using System.Linq;
using System.Security.Claims;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Distributed;
using Microsoft.Extensions.Logging;
using PriceCompareCore.Exceptions;
using PriceCompareData.Common;
using PriceCompareData.Data;
using PriceCompareData.DTOs;
using PriceCompareData.Entities.Catalogue;
using PriceCompareWeb.Controllers.Models;
using PriceCompareWeb.Services;

namespace PriceCompareWeb.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    public class ProductsController : ControllerBase
    {
        private readonly PriceCompareCore.Interfaces.IProductService _productService;
        private readonly ILogger<ProductsController> _logger;
        private readonly AppDbContext _db;
        private readonly PriceCompareCore.Services.IProductDescriptionSearchService _descriptionSearchService;
        private readonly IDistributedCache _cache;
        private readonly CatalogueSavingsReader? _savings;

        // BTS-154: products change once a week (scrape import), so a 60-minute TTL mostly meant
        // users paying for the rebuild. The cache key carries a data version (see
        // GetDataVersionAsync) so a fresh import invalidates entries immediately despite the long TTL.
        private static readonly DistributedCacheEntryOptions _productsCacheOptions =
            new() { AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(24) };

        private static readonly DistributedCacheEntryOptions _dataVersionCacheOptions =
            new() { AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(5) };

        private const string DataVersionCacheKey = "products:data-version";

        // Last-updated times change once per scrape import; 5 minutes matches the data-version lookup.
        private static readonly DistributedCacheEntryOptions _lastUpdatedCacheOptions =
            new() { AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(5) };

        private const string LastUpdatedCacheKey = "products:last-updated";

        private static readonly (int ShopType, string Name)[] KnownShops =
        {
            (ShopType.COLES, "Coles"),
            (ShopType.WOOLWORTHS, "Woolworths"),
        };

        public ProductsController(
            PriceCompareCore.Interfaces.IProductService productService,
            ILogger<ProductsController> logger,
            AppDbContext db,
            PriceCompareCore.Services.IProductDescriptionSearchService descriptionSearchService,
            IDistributedCache cache,
            CatalogueSavingsReader? savings = null)
        {
            _productService = productService;
            _logger = logger;
            _db = db;
            _descriptionSearchService = descriptionSearchService;
            _cache = cache;
            _savings = savings;
        }

        /// <summary>
        /// Get products with pagination and optional filters.
        /// </summary>
        [HttpGet]
        public async Task<IActionResult> GetProducts([FromQuery] int page = 1, [FromQuery] int pageSize = 20,
            [FromQuery] string? name = null, [FromQuery] int? shopType = null, [FromQuery] int? categoryId = null,
            [FromQuery] bool includePrice = true, [FromQuery] string? rankingVersion = null,
            CancellationToken ct = default)
        {
            if (page < 1) page = 1;
            if (pageSize < 1) pageSize = 20;
            if (pageSize > 200) pageSize = 200;

            var canRank = includePrice && string.IsNullOrWhiteSpace(name) && shopType is null && categoryId is null;
            var snapshot = canRank && _savings is not null ? await _savings.GetActiveAsync(ct) : null;
            var activeVersion = snapshot?.Id.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "none";
            if (canRank && rankingVersion is not null && rankingVersion != activeVersion)
                page = 1;

            return await GetProductsPageAsync(page, pageSize, name, shopType, categoryId, includePrice, snapshot, ct);
        }

        private async Task<IActionResult> GetProductsPageAsync(int page, int pageSize, string? name, int? shopType,
            int? categoryId, bool includePrice, CatalogueSavingsSnapshot? snapshot, CancellationToken ct)
        {
            var activeVersion = snapshot?.Id.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "none";
            // Products change once per week (scrape day). Cache the full shaped response
            // (including latest prices) for 5 minutes to avoid repeated heavy DB queries.
            var dataVersion = await GetDataVersionAsync();
            var cacheKey = $"products:v{dataVersion}:ranking:{activeVersion}:p{page}:ps{pageSize}:n{name ?? ""}:st{shopType?.ToString() ?? ""}:cat{categoryId?.ToString() ?? ""}:ip{(includePrice ? 1 : 0)}";
            try
            {
                var cachedJson = await _cache.GetStringAsync(cacheKey);
                if (cachedJson != null)
                {
                    if (snapshot is not null && !_savings!.IsValid(snapshot))
                        return await GetProductsPageAsync(1, pageSize, name, shopType, categoryId, includePrice, null, ct);

                    _logger.LogInformation("GetProducts cache hit key={Key}", cacheKey);
                    return Content(cachedJson, "application/json");
                }
            }
            catch (Exception cacheEx)
            {
                _logger.LogWarning(cacheEx, "GetProducts cache read failed; proceeding without cache.");
            }

            try
            {
                _logger.LogInformation("GetProducts start page={Page} pageSize={PageSize} includePrice={IncludePrice}", page, pageSize, includePrice);
                int total;
                System.Collections.Generic.List<SavingsPageRow> items;
                if (snapshot is not null)
                {
                    total = snapshot.Total;
                    items = await _savings!.ReadPageAsync(snapshot, page, pageSize, ct);
                }
                else
                {
                    var ordinary = await _productService.GetProductsAsync(page, pageSize, name, shopType, categoryId);
                    total = ordinary.Total;
                    items = ordinary.Items.Select(product => new SavingsPageRow(product, null)).ToList();
                }
                _logger.LogInformation("GetProducts items={Count}", items.Count);

                var regularProducts = items.Where(item => item.Entry?.OwnPriceCents is null).Select(item => item.Product).ToArray();
                var names = regularProducts
                    .Where(p => !string.IsNullOrEmpty(p.Name))
                    .Select(p => p.Name!)
                    .Distinct()
                    .ToList();

                var shopTypes = regularProducts
                    .Where(p => p.ShopType.HasValue)
                    .Select(p => p.ShopType!.Value)
                    .Distinct()
                    .ToList();

                var priceMap = new System.Collections.Generic.Dictionary<(string Name, int ShopType), (decimal? Price, string? PromoText)>();
                if (includePrice && names.Count > 0 && shopTypes.Count > 0)
                {
                    try
                    {
                        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                        cts.CancelAfter(TimeSpan.FromSeconds(5));
                        var latestPrices = await _db.PriceHistory
                            .AsNoTracking()
                            .Where(ph => ph.Name != null
                                         && names.Contains(ph.Name!)
                                         && ph.ShopType.HasValue
                                         && shopTypes.Contains(ph.ShopType!.Value))
                            .GroupBy(ph => new { ph.Name, ph.ShopType })
                            .Select(g => g
                                .OrderByDescending(x => x.ScrapedAt)
                                .Select(x => new
                                {
                                    x.Name,
                                    x.ShopType,
                                    CurrentPrice = (decimal?)x.CurrentPrice,
                                    x.PromoText
                                })
                                .FirstOrDefault())
                            .ToListAsync(cts.Token);

                        _logger.LogInformation("PriceHistory rows={Count}", latestPrices.Count);

                        priceMap = latestPrices
                            .Where(k => k != null && k.Name != null && k.ShopType.HasValue)
                            .ToDictionary(
                                k => (Name: k!.Name!, ShopType: k!.ShopType!.GetValueOrDefault()),
                                v => (v!.CurrentPrice, v.PromoText)
                            );
                    }
                    catch (OperationCanceledException ex)
                    {
                        _logger.LogWarning(ex, "PriceHistory query timed out; returning products without price.");
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "PriceHistory query failed; returning products without price.");
                    }
                }

                var shaped = items.Select(item =>
                {
                    var p = item.Product;
                    var entry = item.Entry;
                    var info = p.ShopType.HasValue ? priceMap.GetValueOrDefault((p.Name, p.ShopType.Value)) : default;
                    var ranked = entry?.OwnPriceCents is int own && entry.OtherPriceCents is int other
                        ? new
                        {
                            otherProductId = entry.OtherProductId, otherName = entry.OtherProductName,
                            otherShopType = entry.OtherShopType, otherPriceCents = other, differenceCents = other - own,
                            ownCatalogueRegion = entry.OwnCatalogueRegion, otherCatalogueRegion = entry.OtherCatalogueRegion
                        }
                        : null;
                    return new
                    {
                        productId = p.ProductId, name = p.Name, shopType = p.ShopType,
                        sizeValue = p.SizeValue, sizeUnit = p.SizeUnit, brand = p.Brand, imageUrl = p.ImageUrl,
                        price = ranked is null ? info.Price : entry!.OwnPriceCents / 100m,
                        promoText = ranked is null ? info.PromoText : null,
                        rankedSavings = ranked
                    };
                }).ToList();

                if (snapshot is not null && !_savings!.IsValid(snapshot))
                    return await GetProductsPageAsync(1, pageSize, name, shopType, categoryId, includePrice, null, ct);

                var responsePayload = new
                {
                    Page = page,
                    PageSize = pageSize,
                    Count = total,
                    Products = shaped,
                    rankingVersion = activeVersion,
                    rankingValidUntilUtc = snapshot?.ValidUntilUtc
                };
                var responseJson = JsonSerializer.Serialize(responsePayload);

                // Only cache when items were actually returned; a (total>0, items=[]) result means
                // the items query timed out — caching it would lock users out for 60 minutes.
                if (shaped.Count > 0 || total == 0)
                {
                    try
                    {
                        var expiration = snapshot is null ? _productsCacheOptions :
                            new DistributedCacheEntryOptions { AbsoluteExpiration = new DateTimeOffset(snapshot.ValidUntilUtc) };
                        await _cache.SetStringAsync(cacheKey, responseJson, expiration, ct);
                    }
                    catch (Exception cacheEx)
                    {
                        _logger.LogWarning(cacheEx, "GetProducts cache write failed; response still returned.");
                    }
                }
                else
                {
                    _logger.LogWarning("GetProducts skipping cache write: total={Total} but items=0 (likely items query timeout).", total);
                }

                return Content(responseJson, "application/json");
            }
            catch (Exception ex) when (snapshot is not null && ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Could not read savings snapshot {Id}; showing the ordinary catalogue.", snapshot.Id);
                return await GetProductsPageAsync(1, pageSize, name, shopType, categoryId, includePrice, null, ct);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogError(ex, "Failed to get products");
                return StatusCode(500, "Failed to get products");
            }
        }

        /// <summary>
        /// Latest scrape timestamp, used as a cache-key component so a weekly import invalidates the
        /// cached product pages straight away instead of waiting out the 24-hour TTL. The lookup
        /// itself is cached for 5 minutes and is an index scan on (shoptype, lastseenat).
        /// </summary>
        private async Task<string> GetDataVersionAsync()
        {
            try
            {
                var cached = await _cache.GetStringAsync(DataVersionCacheKey);
                if (!string.IsNullOrEmpty(cached))
                {
                    return cached;
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Data version cache read failed; querying the database.");
            }

            string version;
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                var latest = await _db.Products
                    .AsNoTracking()
                    .MaxAsync(p => (DateTime?)p.LastSeenAt, cts.Token);
                version = latest?.ToString("yyyyMMddHHmm") ?? "none";
            }
            catch (Exception ex)
            {
                // Never fail the request over the version lookup — fall back to a shared bucket.
                _logger.LogWarning(ex, "Data version query failed; using the fallback cache version.");
                return "unknown";
            }

            try
            {
                await _cache.SetStringAsync(DataVersionCacheKey, version, _dataVersionCacheOptions);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Data version cache write failed.");
            }

            return version;
        }

        /// <summary>
        /// When product prices were last refreshed, overall and per shop (UTC). Public, so guests
        /// can see how fresh the data is. Reads MAX(lastseenat) per shop — the same value the
        /// product list uses to pick each shop's latest scrape — via IX_Products_ShopType_LastSeenAt,
        /// and caches the answer for 5 minutes.
        /// </summary>
        [HttpGet("last-updated")]
        public async Task<IActionResult> GetLastUpdated(CancellationToken cancellationToken)
        {
            try
            {
                var cached = await _cache.GetStringAsync(LastUpdatedCacheKey, cancellationToken);
                if (!string.IsNullOrEmpty(cached))
                {
                    var hit = JsonSerializer.Deserialize<LastUpdatedDto>(cached);
                    if (hit != null)
                    {
                        return Ok(hit);
                    }
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Last-updated cache read failed; querying the database.");
            }

            LastUpdatedDto result;
            try
            {
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                cts.CancelAfter(TimeSpan.FromSeconds(10));
                var perShop = await _db.Products
                    .AsNoTracking()
                    .Where(p => p.ShopType.HasValue)
                    .GroupBy(p => p.ShopType!.Value)
                    .Select(g => new { ShopType = g.Key, MaxAt = g.Max(p => p.LastSeenAt) })
                    .ToListAsync(cts.Token);

                var shops = KnownShops
                    .Select(k => new ShopLastUpdatedDto(
                        k.ShopType,
                        k.Name,
                        AsUtc(perShop.FirstOrDefault(x => x.ShopType == k.ShopType)?.MaxAt)))
                    .ToList();

                var overall = perShop.Count == 0 ? (DateTime?)null : AsUtc(perShop.Max(x => x.MaxAt));
                result = new LastUpdatedDto(overall, shops);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to get last-updated times");
                return StatusCode(500, "Failed to get last-updated times");
            }

            try
            {
                await _cache.SetStringAsync(LastUpdatedCacheKey, JsonSerializer.Serialize(result), _lastUpdatedCacheOptions, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Last-updated cache write failed.");
            }

            return Ok(result);
        }

        // lastseenat is written with DateTime.UtcNow; mark it UTC so JSON carries the "Z".
        private static DateTime? AsUtc(DateTime? value) =>
            value.HasValue && value.Value.Kind != DateTimeKind.Utc
                ? DateTime.SpecifyKind(value.Value, DateTimeKind.Utc)
                : value;

        /// <summary>
        /// Returns price history for a given product name and shop.
        /// </summary>
        [HttpGet("priceHistory")]
        [AllowAnonymous]
        public async Task<IActionResult> GetPriceHistory(
            [FromQuery] string name,
            [FromQuery] int shopType,
            [FromQuery] int? offerType = null)
        {
            if (string.IsNullOrWhiteSpace(name))
                return BadRequest("name is required");

            try
            {
                _logger.LogInformation(
                    "GetPriceHistory name={Name} shopType={ShopType} offerType={OfferType}",
                    name, shopType, offerType);

                var query = _db.PriceHistory
                    .AsNoTracking()
                    .Where(p => p.Name == name && p.ShopType == shopType);

                if (offerType.HasValue)
                    query = query.Where(p => p.OfferType == offerType.Value);

                var history = await query
                    .OrderBy(p => p.ScrapedAt)
                    .Select(p => new
                    {
                        scrapedAt = p.ScrapedAt,
                        currentPrice = p.CurrentPrice,
                        promoText = p.PromoText
                    })
                    .ToListAsync();

                _logger.LogInformation(
                    "GetPriceHistory returned {Count} records for name={Name} shopType={ShopType}",
                    history.Count, name, shopType);

                return Ok(history);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to get price history for name={Name} shopType={ShopType}", name, shopType);
                return StatusCode(500, "Failed to get price history");
            }
        }

        /// <summary>
        /// POST /api/Products/search-by-description
        /// Natural language product search via LLM keyword extraction.
        /// Rate limited to 3 LLM calls per 24 hours per user (or per IP if anonymous).
        /// </summary>
        [HttpPost("search-by-description")]
        public async Task<IActionResult> SearchByDescription([FromBody] DescriptionSearchRequest request)
        {
            if (string.IsNullOrWhiteSpace(request.Query))
                return BadRequest(new { error = "query_required", message = "Query is required." });

            if (request.Query.Length > 500)
                return BadRequest(new { error = "query_too_long", message = "Query must be 500 characters or fewer." });

            var userId = User.FindFirstValue(ClaimTypes.NameIdentifier);
            var callerId = !string.IsNullOrEmpty(userId)
                ? $"user:{userId}"
                : $"ip:{HttpContext.Connection.RemoteIpAddress}";

            try
            {
                var result = await _descriptionSearchService.SearchAsync(request, callerId);
                return Ok(result);
            }
            catch (AiSearchRateLimitExceededException)
            {
                return StatusCode(429, new
                {
                    error = "daily_limit_exceeded",
                    message = "You have used all 3 free AI searches for today. Try again tomorrow."
                });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error in SearchByDescription for callerId={CallerId}", callerId);
                return StatusCode(500, new { error = "internal_error", message = "An unexpected error occurred." });
            }
        }
    }
}
