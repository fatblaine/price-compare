using System;
using System.Text.RegularExpressions;

namespace PriceCompareCore.Utils
{
    public static class BasketPriceRules
    {
        private static readonly Regex ConditionalPrice = new(
            @"\b(?:multi[- ]?buy|members?(?:hip)?|everyday rewards|rewards price|flybuys|club(?:card)? price|app (?:only|price)|coupon|voucher|with (?:card|code)|[2-9]\d*\s+for|1\d+\s+for|buy\s+\d+|\d+\s*\+\s*(?:for|at)|per\s*(?:kg|kilo(?:gram)?)|loose)\b|/\s*kg\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        public static DateOnly WeekStart(DateOnly date)
        {
            var daysSinceWednesday = (7 + (int)date.DayOfWeek - (int)DayOfWeek.Wednesday) % 7;
            return date.AddDays(-daysSinceWednesday);
        }

        public static bool HasConditions(string? text) =>
            !string.IsNullOrWhiteSpace(text) && ConditionalPrice.IsMatch(text);

        public static bool IsSinglePackUnit(string? unit) =>
            unit?.Trim().ToLowerInvariant() is "each" or "ea" or "pk" or "pack";
    }
}
