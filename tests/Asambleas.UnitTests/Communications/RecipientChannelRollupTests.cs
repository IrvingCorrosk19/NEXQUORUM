using Asambleas.Application.Communications;
using FluentAssertions;

namespace Asambleas.UnitTests.Communications;

public sealed class RecipientChannelRollupTests
{
    private static readonly DateTimeOffset Now = new(2026, 11, 30, 16, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Portal_delivery_is_not_a_pending_email_when_email_was_not_requested()
    {
        var result = RecipientChannelRollup.Evaluate(
            ["Portal"],
            [Fact("Portal", "Delivered")],
            recipientValid: true,
            Now,
            TimeSpan.FromSeconds(45));

        result.Aggregate.Should().Be("Delivered");
        result.PendingOnRequestedChannels.Should().BeFalse();
        result.Channels.Select(channel => channel.Channel).Should().Equal("Portal");
    }

    [Fact]
    public void A_requested_email_without_a_delivery_stays_pending_beside_a_delivered_portal()
    {
        var result = RecipientChannelRollup.Evaluate(
            ["Portal", "Email"],
            [Fact("Portal", "Delivered")],
            recipientValid: true,
            Now,
            TimeSpan.FromSeconds(45));

        result.PendingOnRequestedChannels.Should().BeTrue();
        result.Channels.Should().Contain(channel => channel.Channel == "Email" && channel.Status == "NotSent");
        result.Channels.Should().Contain(channel => channel.Channel == "Portal" && channel.Status == "Delivered");
    }

    [Fact]
    public void Accepted_send_is_not_the_same_as_a_confirmed_delivery()
    {
        var result = RecipientChannelRollup.Evaluate(
            ["Email"],
            [Fact("Email", "Sent")],
            recipientValid: true,
            Now,
            TimeSpan.FromSeconds(45));

        result.Aggregate.Should().Be("Sent");
        result.PendingOnRequestedChannels.Should().BeFalse();
    }

    [Fact]
    public void An_unrequested_failed_email_does_not_make_a_portal_delivery_pending()
    {
        var result = RecipientChannelRollup.Evaluate(
            ["Portal"],
            [Fact("Portal", "Delivered"), Fact("Email", "Failed")],
            recipientValid: true,
            Now,
            TimeSpan.FromSeconds(45));

        result.PendingOnRequestedChannels.Should().BeFalse();
        result.Channels.Should().NotContain(channel => channel.Channel == "Email");
    }

    private static RecipientChannelRollup.DeliveryFact Fact(string channel, string status) =>
        new(channel, status, Now.AddMinutes(-5), Now.AddMinutes(-6));
}
