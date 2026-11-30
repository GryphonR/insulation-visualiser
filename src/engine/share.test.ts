import { describe, expect, it } from 'vitest';
import { redact } from './share';
import { newProject, withPostcode } from './house-scenarios';
import { parseProjectFile } from './projects';
import { customMaterials, customMaterialsIn, keepMaterials } from './data';

describe('shared snapshot', () => {
  it('keeps only the postcode district and drops the customer details', () => {
    const p = { ...withPostcode(newProject(), 'M14 5AB'), customer: 'Ms Smith', address: '1 High St', number: 'J-7', trace: { images: { 0: 'data:' } } } as any;
    const q = redact(p, 'House in M14');
    expect(q).not.toHaveProperty('customer');
    expect(q).not.toHaveProperty('address');
    expect(q).not.toHaveProperty('number');
    expect(q).not.toHaveProperty('trace');
    expect(q.scenarios.every((s) => s.house.climate.postcode === 'M14' && s.house.name === 'House in M14')).toBe(true);
    expect(JSON.stringify(q)).not.toMatch(/5AB|Smith|High St/);
  });

  it('only borrows a shared project\'s custom materials, until the viewer makes their own copy', () => {
    const p = newProject();
    p.scenarios[0].house.buildups[0].layers.push(['zz-sharer', 50]);
    const text = JSON.stringify({ ...p, materials: [{ id: 'zz-sharer', name: 'Sharer\'s board', k: 0.04, rho: 30, cp: 1400, t: 50 }] });
    const q = parseProjectFile(text, false)!;
    const layers = q.scenarios.flatMap((s) => s.house.buildups.flatMap((b) => b.layers));
    expect(layers.some(([id]) => id === 'zz-sharer')).toBe(true); // drawn and run
    expect(customMaterials().map((m) => m.id)).not.toContain('zz-sharer'); // not listed, stored or synced
    expect(customMaterialsIn(layers).map((m) => m.id)).toContain('zz-sharer'); // still carried if exported
    keepMaterials(layers);
    expect(customMaterials().map((m) => m.id)).toContain('zz-sharer');
  });
});
