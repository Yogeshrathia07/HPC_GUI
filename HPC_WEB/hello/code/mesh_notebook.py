# ─── Cell 1 ───────────────────────────────────────────────────────
import numpy as np
import matplotlib.pyplot as plt
from scipy.spatial import ConvexHull
from matplotlib.patches import Polygon
import random

random.seed(42)
np.random.seed(42)

# ─── Cell 2 ───────────────────────────────────────────────────────
# ── Choose number of points ──
n = 80

cloud = np.random.uniform(0, 10, size=(n, 2))
print(f"Generated {n} random points.")

plt.figure(figsize=(6, 6))
plt.gca().set_facecolor('#1a1a2e')
plt.gcf().patch.set_facecolor('#0d0d1a')
plt.scatter(cloud[:, 0], cloud[:, 1], c='white', s=15, alpha=0.7)
plt.title(f'Point Cloud ({n} points)', color='white', fontsize=14)
plt.gca().set_aspect('equal')
plt.gca().tick_params(colors='grey')
for spine in plt.gca().spines.values(): spine.set_color('grey')
plt.show()

# ─── Cell 3 ───────────────────────────────────────────────────────
def inverse_map(r, dr, cloud, indices):
    """Map cloud points around r: closer points go farther, farther go closer."""
    dr2 = dr * dr
    mapped = []
    for i in indices:
        d = np.linalg.norm(cloud[i] - r)
        if d < 1e-12:
            continue
        scale = dr2 / (d * d)
        mp = r + (cloud[i] - r) * scale
        mapped.append((mp, i))
    return mapped


def maximal_polytope(r, cloud, indices):
    """Compute maximal polytope around random point r."""
    if len(indices) < 3:
        return r, indices

    # step A: min distance from r to cloud
    dists = [np.linalg.norm(cloud[i] - r) for i in indices]
    dists = [d for d in dists if d > 1e-12]
    if not dists:
        return r, indices
    dr = min(dists)

    # step B: inverse map
    mapped = inverse_map(r, dr, cloud, indices)
    if len(mapped) < 3:
        return r, [m[1] for m in mapped]

    # step C: convex hull of mapped points
    mapped_pts = np.array([m[0] for m in mapped])
    try:
        hull = ConvexHull(mapped_pts)
        boundary = [mapped[i][1] for i in hull.vertices]
    except:
        boundary = [m[1] for m in mapped]

    return r, boundary


def partition(center, boundary, cloud, indices):
    """Split indices into inside (within max boundary dist) and outside."""
    bset = set(boundary)
    max_d = max(np.linalg.norm(cloud[b] - center) for b in boundary)

    inside, outside = [], []
    for i in indices:
        if i in bset or np.linalg.norm(cloud[i] - center) <= max_d:
            inside.append(i)
        else:
            outside.append(i)
    return inside, outside


def generate_mesh(cloud, indices, k=5, depth=0, max_depth=15):
    """Recursively generate polytopal mesh."""
    if len(indices) < 3 or depth >= max_depth:
        if indices:
            center = cloud[indices].mean(axis=0)
            return [(center, indices)]
        return []

    # bounding box with margin
    pts = cloud[indices]
    lo = pts.min(axis=0)
    hi = pts.max(axis=0)
    margin = 0.1 * (hi - lo)
    lo_m, hi_m = lo + margin, hi - margin
    if (lo_m >= hi_m).any():
        lo_m, hi_m = lo, hi

    # step 1: k random interior seeds
    actual_k = min(k, len(indices))
    candidates = []
    for _ in range(actual_k):
        r = np.array([np.random.uniform(lo_m[0], hi_m[0]),
                       np.random.uniform(lo_m[1], hi_m[1])])
        center, boundary = maximal_polytope(r, cloud, indices)
        candidates.append((center, boundary))

    # step 3: pick best
    best = max(candidates, key=lambda c: len(c[1]))
    center, boundary = best

    # step 4: partition and recurse
    inside, outside = partition(center, boundary, cloud, indices)

    result = [(center, boundary)]
    if outside and len(outside) < len(indices):
        result += generate_mesh(cloud, outside, k, depth + 1, max_depth)

    return result

print("Functions defined.")

# ─── Cell 4 ───────────────────────────────────────────────────────
k = max(3, n // 10)
indices = list(range(n))

mesh = generate_mesh(cloud, indices, k=k)

print(f"Result: {len(mesh)} polytopes\n")
for i, (center, boundary) in enumerate(mesh):
    print(f"  Polytope {i} | center=({center[0]:.2f}, {center[1]:.2f}) | boundary={len(boundary)} pts")

# ─── Cell 5 ───────────────────────────────────────────────────────
colors = ['#e94560', '#0f3460', '#48bfe3', '#f72585', '#4cc9f0',
          '#e07c24', '#2d6a4f', '#7209b7', '#4361ee', '#f77f00',
          '#06d6a0', '#118ab2', '#ef476f', '#ffd166', '#073b4c']

fig, axes = plt.subplots(1, 2, figsize=(16, 7))

# ── Left: point cloud ──
ax = axes[0]
ax.set_facecolor('#1a1a2e')
ax.scatter(cloud[:, 0], cloud[:, 1], c='white', s=15, zorder=5, alpha=0.7)
ax.set_title(f'Point Cloud ({n} points)', color='white', fontsize=14)
ax.set_aspect('equal')
ax.tick_params(colors='grey')
for spine in ax.spines.values(): spine.set_color('grey')

# ── Right: mesh ──
ax = axes[1]
ax.set_facecolor('#1a1a2e')

for i, (center, boundary) in enumerate(mesh):
    c = colors[i % len(colors)]
    bpts = cloud[boundary]

    if len(boundary) >= 3:
        angles = np.arctan2(bpts[:, 1] - center[1], bpts[:, 0] - center[0])
        order = np.argsort(angles)
        sorted_pts = bpts[order]
        poly = Polygon(sorted_pts, closed=True, facecolor=c, alpha=0.2,
                      edgecolor=c, linewidth=2)
        ax.add_patch(poly)

    ax.scatter(bpts[:, 0], bpts[:, 1], c=c, s=40, zorder=6,
              edgecolors='white', linewidth=0.5)
    ax.plot(center[0], center[1], 'o', color=c, markersize=8,
            markeredgecolor='white', markeredgewidth=1.5, zorder=7)
    ax.annotate(f'P{i}', (center[0], center[1]), color='white',
               fontsize=8, ha='center', va='bottom',
               xytext=(0, 8), textcoords='offset points')

ax.scatter(cloud[:, 0], cloud[:, 1], c='white', s=10, zorder=4, alpha=0.4)
ax.set_title(f'Polytopal Mesh ({len(mesh)} polytopes)', color='white', fontsize=14)
ax.set_aspect('equal')
ax.tick_params(colors='grey')
for spine in ax.spines.values(): spine.set_color('grey')

fig.patch.set_facecolor('#0d0d1a')
plt.tight_layout()
plt.show()

# ─── Cell 6 ───────────────────────────────────────────────────────
cols = min(4, len(mesh))
rows = (len(mesh) + cols - 1) // cols
fig, axes = plt.subplots(rows, cols, figsize=(4 * cols, 4 * rows))
if len(mesh) == 1:
    axes = np.array([axes])
axes = np.atleast_2d(axes)

for i, (center, boundary) in enumerate(mesh):
    r, c_idx = i // cols, i % cols
    ax = axes[r][c_idx]
    ax.set_facecolor('#1a1a2e')

    # all cloud points faint
    ax.scatter(cloud[:, 0], cloud[:, 1], c='white', s=5, alpha=0.2)

    c = colors[i % len(colors)]
    bpts = cloud[boundary]

    if len(boundary) >= 3:
        angles = np.arctan2(bpts[:, 1] - center[1], bpts[:, 0] - center[0])
        order = np.argsort(angles)
        poly = Polygon(bpts[order], closed=True, facecolor=c, alpha=0.25,
                      edgecolor=c, linewidth=2)
        ax.add_patch(poly)

    ax.scatter(bpts[:, 0], bpts[:, 1], c=c, s=30, edgecolors='white', linewidth=0.5, zorder=5)
    ax.plot(center[0], center[1], '*', color='white', markersize=12, zorder=6)
    ax.set_title(f'P{i}: {len(boundary)} boundary pts', color='white', fontsize=10)
    ax.set_aspect('equal')
    ax.tick_params(colors='grey', labelsize=7)
    for spine in ax.spines.values(): spine.set_color('grey')

# hide empty subplots
for i in range(len(mesh), rows * cols):
    axes[i // cols][i % cols].set_visible(False)

fig.patch.set_facecolor('#0d0d1a')
plt.tight_layout()
plt.show()
