import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { ICON_NAMES, IconComponent, IconName } from './icon.component';

@Component({ imports: [IconComponent], template: '<app-icon [name]="name" />' })
class HostComponent {
  name: string = 'router';
}

function render(name: string): SVGElement {
  const fixture = TestBed.createComponent(HostComponent);
  fixture.componentInstance.name = name;
  fixture.detectChanges();
  return fixture.nativeElement.querySelector('svg') as SVGElement;
}

describe('IconComponent', () => {
  it('renders an svg.i with the mockup path data for a known name', () => {
    const svg = render('router');
    expect(svg.getAttribute('class')).toBe('i');
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.querySelector('rect')?.getAttribute('y')).toBe('13');
    expect(svg.querySelector('path')?.getAttribute('d')).toBe(
      'M7 16.5h.01M10.5 16.5h.01M7 13V8.5M17 13V8.5M9.7 8.2a3.3 3.3 0 0 1 4.6 0M8 5.8a5.7 5.7 0 0 1 8 0',
    );
  });

  it('renders the unknown icon for an unknown name', () => {
    const unknown = render('unknown').innerHTML;
    const svg = render('no-such-icon');
    expect(svg.innerHTML).toBe(unknown);
    expect(svg.querySelector('circle')).not.toBeNull();
  });

  it('has markup for every listed icon name', () => {
    expect(ICON_NAMES.length).toBe(29);
    expect(ICON_NAMES).toContain('gear');
    expect(ICON_NAMES).toContain('lock');
    for (const name of ICON_NAMES as readonly IconName[]) {
      expect(render(name).children.length).toBeGreaterThan(0);
    }
  });
});
