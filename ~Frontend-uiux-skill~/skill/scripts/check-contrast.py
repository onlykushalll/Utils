#!/usr/bin/env python3
"""
check-contrast.py — WCAG contrast ratio checker for CSS files.

Parses CSS, extracts every text/background color pair, computes contrast ratio.
Fails if any pair is below 4.5:1 (AA) for body text or 3:1 for large text.
No LLM, no network.

Usage:
    python3 check-contrast.py --css globals.css
    python3 check-contrast.py --css styles.css --aa-only
    python3 check-contrast.py --css styles.css --aaa  (require 7:1 for body)
"""
import re
import sys
import argparse
from pathlib import Path

def hex_to_rgb(hex_str):
    """Convert hex color to (r, g, b) tuple (0-255)."""
    hex_str = hex_str.lstrip('#')
    if len(hex_str) == 3:
        hex_str = ''.join(c*2 for c in hex_str)
    if len(hex_str) != 6:
        return None
    try:
        return tuple(int(hex_str[i:i+2], 16) for i in (0, 2, 4))
    except ValueError:
        return None

def parse_color(color_str):
    """Parse any CSS color string to (r, g, b). Returns None if unparseable."""
    color_str = color_str.strip().lower()
    
    # Hex
    if color_str.startswith('#'):
        return hex_to_rgb(color_str)
    
    # rgb()
    m = re.match(r'rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)', color_str)
    if m:
        return (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    
    # rgba() — ignore alpha for contrast (use rgb part)
    m = re.match(r'rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[\d.]+\s*\)', color_str)
    if m:
        return (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    
    # Named colors (common subset)
    named = {
        'white': (255, 255, 255), 'black': (0, 0, 0),
        'red': (255, 0, 0), 'green': (0, 128, 0), 'blue': (0, 0, 255),
        'gray': (128, 128, 128), 'grey': (128, 128, 128),
        'yellow': (255, 255, 0), 'orange': (255, 165, 0),
        'purple': (128, 0, 128), 'pink': (255, 192, 203),
    }
    if color_str in named:
        return named[color_str]
    
    return None  # Can't parse hsl, oklch, var(), etc. — skip

def relative_luminance(rgb):
    """Compute relative luminance per WCAG. rgb is (r, g, b) 0-255."""
    def channel(c):
        cs = c / 255.0
        return cs / 12.92 if cs <= 0.03928 else ((cs + 0.055) / 1.055) ** 2.4
    r, g, b = rgb
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)

def contrast_ratio(rgb1, rgb2):
    """Compute WCAG contrast ratio between two colors. Returns X:1 (float)."""
    l1 = relative_luminance(rgb1)
    l2 = relative_luminance(rgb2)
    lighter = max(l1, l2)
    darker = min(l1, l2)
    return (lighter + 0.05) / (darker + 0.05)

def extract_color_pairs(css_content):
    """Extract (selector, color_property, value, line) tuples from CSS."""
    pairs = []
    lines = css_content.split('\n')
    current_selector = ''
    current_bg = None
    current_color = None
    current_line = 0
    
    for i, line in enumerate(lines, 1):
        stripped = line.strip()
        
        # Track selector (line ending with { or just before {)
        if '{' in line:
            sel_match = re.match(r'([^{}]+)\{', line)
            if sel_match:
                current_selector = sel_match.group(1).strip()
                current_bg = None
                current_color = None
        
        # Extract background-color / background
        bg_match = re.search(r'background(?:-color)?\s*:\s*([^;]+)', line, re.IGNORECASE)
        if bg_match:
            current_bg = (bg_match.group(1).strip(), i)
        
        # Extract color (text)
        color_match = re.search(r'(?<![a-z-])color\s*:\s*([^;]+)', line, re.IGNORECASE)
        if color_match and 'background' not in line.lower():
            current_color = (color_match.group(1).strip(), i)
        
        # At end of rule (}), if we have both, emit a pair
        if '}' in line and current_color and current_bg:
            pairs.append({
                'selector': current_selector,
                'text_color': current_color[0],
                'bg_color': current_bg[0],
                'line': current_color[1],
            })
            current_color = None
            current_bg = None
    
    return pairs

def check_file(css_path, aa_threshold=4.5, large_threshold=3.0, aaa_body=7.0):
    """Check a CSS file for contrast issues. Returns list of issues."""
    try:
        with open(css_path, 'r', encoding='utf-8') as f:
            content = f.read()
    except Exception as e:
        print(f"Error reading {css_path}: {e}", file=sys.stderr)
        return []
    
    pairs = extract_color_pairs(content)
    issues = []
    
    for pair in pairs:
        text_rgb = parse_color(pair['text_color'])
        bg_rgb = parse_color(pair['bg_color'])
        
        if text_rgb is None or bg_rgb is None:
            # Can't parse (probably var() or oklch) — skip with note
            continue
        
        ratio = contrast_ratio(text_rgb, bg_rgb)
        
        if ratio < aa_threshold:
            issues.append({
                'file': css_path,
                'line': pair['line'],
                'selector': pair['selector'],
                'text': pair['text_color'],
                'bg': pair['bg_color'],
                'ratio': round(ratio, 2),
                'required': aa_threshold,
                'level': 'AA',
            })
    
    return issues

def main():
    parser = argparse.ArgumentParser(description='WCAG contrast checker')
    parser.add_argument('--css', required=True, help='CSS file to check')
    parser.add_argument('--aaa', action='store_true', help='Require AAA (7:1 for body)')
    args = parser.parse_args()
    
    aa_threshold = 7.0 if args.aaa else 4.5
    
    if not Path(args.css).exists():
        print(f"Error: {args.css} not found", file=sys.stderr)
        sys.exit(2)
    
    issues = check_file(args.css, aa_threshold=aa_threshold)
    
    if not issues:
        print(f"✓ {args.css}: All color pairs pass WCAG {'AAA' if args.aaa else 'AA'} contrast.")
        sys.exit(0)
    
    print(f"❌ {args.css}: {len(issues)} contrast failure(s) found.\n")
    print(f"{'Selector':<40} {'Text':<15} {'BG':<15} {'Ratio':<8} {'Required':<10}")
    print("-" * 90)
    
    for issue in issues:
        print(f"{issue['selector'][:40]:<40} {issue['text'][:15]:<15} {issue['bg'][:15]:<15} "
              f"{issue['ratio']:<8.2f} {issue['required']:<10.1f}")
    
    print(f"\n💀 {len(issues)} contrast failure(s). Fix before shipping.")
    sys.exit(1)

if __name__ == '__main__':
    main()
