using System.Collections.Generic;
using System.Threading.Tasks;
using PriceCompareData.DTOs;
using PriceCompareData.Entities.Compare;

namespace PriceCompareCore.Interfaces
{
    public interface IProductMatchingService
    {
        Task<IReadOnlyList<ProductMatchCandidate>> MatchCandidatesAsync(Product source, int targetShop, int topN);
    }
}
