namespace PriceCompareData.Entities.Catalogue;

public sealed class CatalogueSavingsSnapshot
{
    public long Id { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime ValidUntilUtc { get; set; }
    public long RequestVersion { get; set; }
    public int Total { get; set; }
    public int RankedCount { get; set; }
}

public sealed class CatalogueSavingsEntry
{
    public long SnapshotId { get; set; }
    public int Position { get; set; }
    public Guid ProductId { get; set; }
    public Guid? OtherProductId { get; set; }
    public string? OtherProductName { get; set; }
    public int? OtherShopType { get; set; }
    public int? OwnPriceCents { get; set; }
    public int? OtherPriceCents { get; set; }
    public string? OwnCatalogueRegion { get; set; }
    public string? OtherCatalogueRegion { get; set; }
}
