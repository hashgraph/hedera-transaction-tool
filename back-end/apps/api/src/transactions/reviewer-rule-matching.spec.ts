import { ruleMatches } from './reviewer-rule-matching';

describe('ruleMatches', () => {
  const entities = [
    { hederaId: '0.0.1', entityRole: 'fee_payer' },
    { hederaId: '0.0.2', entityRole: 'sender' },
  ];

  it('matches on entity id when the rule has no role', () => {
    expect(ruleMatches({ hederaId: '0.0.2', entityRole: null }, entities)).toBe(true);
  });

  it('matches only when the entity plays the rule role', () => {
    expect(ruleMatches({ hederaId: '0.0.2', entityRole: 'sender' }, entities)).toBe(true);
    expect(ruleMatches({ hederaId: '0.0.2', entityRole: 'receiver' }, entities)).toBe(false);
  });

  it('does not match a role held by a different entity', () => {
    expect(ruleMatches({ hederaId: '0.0.1', entityRole: 'sender' }, entities)).toBe(false);
  });

  it('does not match an unrelated entity or an empty transaction', () => {
    expect(ruleMatches({ hederaId: '0.0.9', entityRole: null }, entities)).toBe(false);
    expect(ruleMatches({ hederaId: '0.0.1', entityRole: null }, [])).toBe(false);
  });
});
