import { strict as assert } from "node:assert";
import test from "node:test";
import {
  buildApprovalDigest,
  buildApprovalReminder,
  buildFinalizedDigest,
  buildVoteDigest,
  buildVoteReminder,
  getMentionGroups,
  setMentionGroups,
} from "./botDigests.js";

const CLOSE = Date.parse("2025-11-22T12:00:00.000Z");
const approvalItem = { id: "a1", question: "Will A beat B?", closesAtMs: CLOSE, stage: "approve" as const, createdMs: 0 };

test("approval messages tag market creators and vote messages tag validators, by name", () => {
  setMentionGroups({ owners: [{ name: "Olu", id: 33 }], creators: [{ name: "Ada", id: 11 }], validators: [{ name: "Bayo <x>", id: 22 }] });
  try {
    const approval = buildApprovalDigest([approvalItem]);
    assert.match(approval, /Market creators \(approve\): <a href="tg:\/\/user\?id=11">Ada<\/a>/);
    assert.doesNotMatch(approval, /Bayo/);
    assert.match(buildApprovalReminder([approvalItem]), /id=11/);

    const reminder = buildVoteReminder([{ marketId: "1", question: "Q?", voteByMs: CLOSE }]);
    assert.match(reminder, /Validators: <a href="tg:\/\/user\?id=22">Bayo &lt;x&gt;<\/a>/);
    const vote = buildVoteDigest([
      { marketId: "1", question: "Q?", outcome: "YES", observedValue: 2, targetValue: 1, comparison: "ABOVE", provider: "fred", voteByMs: CLOSE },
    ]);
    assert.match(vote, /id=22/);
    assert.doesNotMatch(vote, /Ada/);

    // Notices that need no action tag nobody.
    assert.doesNotMatch(buildFinalizedDigest([{ marketId: "5", question: "Q?", outcome: "YES" }]), /tg:\/\/user/);
  } finally {
    setMentionGroups(undefined);
  }
});

test("with nobody to tag, the messages are unchanged", () => {
  setMentionGroups({ owners: [], creators: [], validators: [] });
  try {
    assert.doesNotMatch(buildApprovalDigest([approvalItem]), /Market creators/);
  } finally {
    setMentionGroups(undefined);
  }
});

test("review steps tag only the owner and approve steps tag only the market creators", () => {
  setMentionGroups({ owners: [{ name: "Olu", id: 33 }], creators: [{ name: "Ada", id: 11 }], validators: [] });
  try {
    const review = buildApprovalDigest([{ ...approvalItem, stage: "review" }]);
    assert.match(review, /Owner \(review\): <a href="tg:\/\/user\?id=33">Olu<\/a>/);
    assert.doesNotMatch(review, /Ada/);
    const approve = buildApprovalReminder([approvalItem]);
    assert.match(approve, /id=11/);
    assert.doesNotMatch(approve, /Olu/);
    const both = buildApprovalDigest([{ ...approvalItem, stage: "review" }, approvalItem]);
    assert.match(both, /id=33/);
    assert.match(both, /id=11/);
  } finally {
    setMentionGroups(undefined);
  }
});

test("the repository file lists three creators and the five validators", () => {
  setMentionGroups(undefined);
  const groups = getMentionGroups();
  assert.equal(groups.owners.length, 1);
  assert.equal(groups.creators.length, 3);
  assert.equal(groups.validators.length, 5);
  assert.ok(!groups.validators.some((person) => person.id === groups.owners[0]?.id), "the owner is not a validator");
  assert.ok([...groups.owners, ...groups.creators, ...groups.validators].every((person) => person.name && person.id > 0));
});
