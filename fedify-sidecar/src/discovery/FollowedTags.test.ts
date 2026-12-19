import { describe, expect, it, vi } from 'vitest';
import { fediBuzzTagRelay, followerIdFor, FollowedTags, normalizeFollowedTag } from './FollowedTags.js';

describe('followed tags', () => {
  it('keeps tags lower case without #, and only a hash of the WebID', () => {
    expect(normalizeFollowedTag('#ArtificialIntelligence')).toBe('artificialintelligence');
    expect(normalizeFollowedTag('two words')).toBeNull();
    expect(followerIdFor('https://pod.example/alice')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('builds the fedi.buzz tag relay address', () => {
    expect(fediBuzzTagRelay('ai')).toBe('https://relay.fedi.buzz/tag/ai');
    expect(fediBuzzTagRelay('привет')).toBe('https://relay.fedi.buzz/tag/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82');
  });

  it('sends one atomic update with the normalized tags, and refuses a raw WebID as follower', async () => {
    const redis = { eval: vi.fn(async () => 2), zrevrangebyscore: vi.fn(async () => ['ai']) };
    const tags = new FollowedTags(redis);
    const follower = followerIdFor('https://pod.example/alice');
    await tags.setFollowerTags(follower, ['#AI', 'ai', 'ArtificialIntelligence', 'bad tag']);
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('ZINCRBY'), 2, `followed-tags:v1:follower:${follower}`, 'followed-tags:v1:counts', 'ai', 'artificialintelligence');
    await expect(tags.setFollowerTags('https://pod.example/alice', [])).rejects.toThrow();
    expect(await tags.tags(10)).toEqual(['ai']);
    expect(redis.zrevrangebyscore).toHaveBeenCalledWith('followed-tags:v1:counts', '+inf', 1, 'LIMIT', 0, 10);
  });
});
