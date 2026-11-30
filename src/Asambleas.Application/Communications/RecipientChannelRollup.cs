namespace Asambleas.Application.Communications;

/// <summary>
/// Delivery state for the channels a convocation actually requested.
/// A channel that was never requested is not a pending send.
/// </summary>
public static class RecipientChannelRollup
{
    public sealed record ChannelState(string Channel, string Status, bool Requested);

    public sealed record Result(
        string Aggregate,
        bool PendingOnRequestedChannels,
        IReadOnlyList<ChannelState> Channels,
        DateTimeOffset? LastSentAtUtc,
        int AttemptCount,
        bool CanResend);

    public readonly record struct DeliveryFact(
        string Channel,
        string Status,
        DateTimeOffset? SentAtUtc,
        DateTimeOffset CreatedAtUtc);

    public static Result Evaluate(
        IReadOnlyCollection<string> requestedChannels,
        IEnumerable<DeliveryFact> deliveries,
        bool recipientValid,
        DateTimeOffset utcNow,
        TimeSpan cooldown)
    {
        var requested = requestedChannels
            .Where(channel => !string.IsNullOrWhiteSpace(channel))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var requestedSet = new HashSet<string>(requested, StringComparer.OrdinalIgnoreCase);

        var latest = deliveries
            .Where(row => requestedSet.Contains(row.Channel))
            .GroupBy(row => row.Channel, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                group => group.Key,
                group => group.OrderByDescending(row => row.SentAtUtc ?? row.CreatedAtUtc).First(),
                StringComparer.OrdinalIgnoreCase);

        var states = new List<ChannelState>(requested.Count);
        var pending = false;
        foreach (var channel in requested)
        {
            if (!latest.TryGetValue(channel, out var row))
            {
                states.Add(new ChannelState(channel, "NotSent", true));
                pending = true;
                continue;
            }

            states.Add(new ChannelState(channel, row.Status, true));
            if (!IsSatisfied(row.Status)) pending = true;
        }

        var relevant = deliveries.Where(row => requestedSet.Contains(row.Channel)).ToList();
        DateTimeOffset? lastSent = null;
        foreach (var row in relevant)
        {
            if (row.SentAtUtc is DateTimeOffset sent && (lastSent is null || sent > lastSent))
            {
                lastSent = sent;
            }
        }
        var canResend = recipientValid && (lastSent is null || lastSent <= utcNow - cooldown);

        return new Result(
            Aggregate(states, pending),
            requested.Count > 0 && pending,
            states,
            lastSent,
            relevant.Count,
            canResend);
    }

    public static bool IsSatisfied(string? status) =>
        status is "Sent" or "Delivered" or "Read" or "Skipped";

    private static string Aggregate(IReadOnlyList<ChannelState> states, bool pending)
    {
        if (states.Count == 0) return "NotSent";
        if (states.All(state => state.Status is "Delivered" or "Read")) return "Delivered";
        if (!pending && states.Any(state => state.Status == "Sent")) return "Sent";
        if (!pending && states.All(state => state.Status == "Skipped")) return "Skipped";
        if (states.Any(state => state.Status is "Failed" or "Bounced" or "DeadLetter")) return "Failed";
        if (states.All(state => state.Status == "NotSent")) return "NotSent";
        return "Pending";
    }
}
