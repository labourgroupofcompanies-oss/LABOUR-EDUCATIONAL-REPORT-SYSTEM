/**
 * Dynamic Assessment Calculation Engine
 * Replaces hardcoded logic with dynamic database-driven configurations.
 */

/**
 * Calculates the Continuous Assessment (CA) Score based on the selected model.
 * @param {number[]} caScores - Array of raw scores (assumed to be out of 100).
 * @param {object} settings - Global settings object.
 * @returns {number} The computed and scaled CA score.
 */
export const calculateCaTotal = (caScores = [], settings) => {
  if (!settings || !settings.caBreakdown || !Array.isArray(caScores) || !caScores.length) return 0;

  const caWeightNum = Number(settings?.caWeight);
  const effectiveCaWeight = Number.isFinite(caWeightNum) && caWeightNum > 0 ? caWeightNum : 30;

  // Use strictly the active breakdown (ignore enabled flag, filter by count > 0)
  const activeBreakdown = Array.isArray(settings.caBreakdown) ? settings.caBreakdown : [];
  const enabledComponents = activeBreakdown.filter(c => c && Number(c.count) > 0);

  // Generate a flat list of column descriptors
  const columns = [];
  enabledComponents.forEach(component => {
    const count = Number(component.count) || 0;
    const maxVal = Number(component.maxScore);
    for (let i = 0; i < count; i++) {
      columns.push({
        componentId: component.id,
        maxScore: Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 100
      });
    }
  });

  // Map entered scores to their respective columns (preserving overflow legacy entries if breakdown shrank)
  const items = [];
  caScores.forEach((score, index) => {
    if (score === '' || score === null || score === undefined) return;
    const raw = parseFloat(score);
    if (!isNaN(raw)) {
      if (columns[index]) {
        items.push({
          raw,
          max: columns[index].maxScore,
          componentId: columns[index].componentId,
          percentage: (raw / columns[index].maxScore) * 100
        });
      } else {
        const inferredMax = raw <= 10 ? 10 : raw <= 15 ? 15 : raw <= 20 ? 20 : raw <= 30 ? 30 : 100;
        items.push({
          raw,
          max: inferredMax,
          componentId: `legacy_${index}`,
          percentage: (raw / inferredMax) * 100
        });
      }
    }
  });

  if (items.length === 0) return 0;

  let averagePercentage = 0;

  if (!settings.caModel || settings.caModel === 'simple_mean') {
    // Simple Mean: Sum of all entered raw scores divided by sum of their respective max scores
    const sumRaw = items.reduce((acc, item) => acc + item.raw, 0);
    const sumMax = items.reduce((acc, item) => acc + item.max, 0);
    if (sumMax === 0) return 0;
    averagePercentage = (sumRaw / sumMax) * 100;
  } else {
    // Best N Model: Select the top N scored items in EACH component category, sum them up, and find total %
    const bestN = Number(settings.caBestNCount) || 1;
    
    // Group entered scores by component ID (e.g., exercises, tests...)
    const groups = {};
    items.forEach(item => {
      if (!groups[item.componentId]) {
        groups[item.componentId] = [];
      }
      groups[item.componentId].push(item);
    });
    
    const selectedItems = [];
    
    // For each component category, sort descending by percentage score and take top N
    Object.values(groups).forEach(groupItems => {
      const sorted = [...groupItems].sort((a, b) => b.percentage - a.percentage);
      const topN = sorted.slice(0, bestN);
      selectedItems.push(...topN);
    });
    
    const sumRaw = selectedItems.reduce((acc, item) => acc + item.raw, 0);
    const sumMax = selectedItems.reduce((acc, item) => acc + item.max, 0);
    
    if (sumMax === 0) return 0;
    averagePercentage = (sumRaw / sumMax) * 100;
  }

  // Scale the final percentage to the configured caWeight
  const scaledScore = averagePercentage * (effectiveCaWeight / 100);
  if (!Number.isFinite(scaledScore)) return 0;
  return Math.min(effectiveCaWeight, Math.max(0, Math.round(scaledScore)));
};

/**
 * Scales the raw Exam Score to the configured Exam Weight (max bounded).
 * @param {number} examScore - Raw exam score out of 100.
 * @param {object} settings - Global settings object.
 * @returns {number}
 */
export const calculateExamTotal = (examScore, settings) => {
  if (examScore === '' || examScore === null || examScore === undefined || isNaN(parseFloat(examScore))) return 0;
  const caWeightNum = Number(settings?.caWeight);
  const examWeightNum = Number(settings?.examWeight);
  const effectiveExamWeight = Number.isFinite(examWeightNum) && examWeightNum > 0
    ? examWeightNum
    : (Number.isFinite(caWeightNum) && caWeightNum > 0 && caWeightNum < 100 ? (100 - caWeightNum) : 70);
  const raw = Math.min(100, Math.max(0, parseFloat(examScore)));
  const scaled = raw * (effectiveExamWeight / 100);
  if (!Number.isFinite(scaled)) return 0;
  return Math.min(effectiveExamWeight, Math.max(0, Math.round(scaled)));
};

/**
 * Calculates the final Total Score (CA + Exam), strictly clamped between 0 and 100.
 */
export const calculateTotal = (caTotal, examTotal) => {
  const rawTotal = (parseFloat(caTotal) || 0) + (parseFloat(examTotal) || 0);
  return Math.min(100, Math.max(0, Math.round(rawTotal)));
};

export const BECE_GES_GRADING_SCALE = [
  { min: 80, max: 100, grade: '1', remark: 'HIGHEST' },
  { min: 70, max: 79,  grade: '2', remark: 'HIGHER' },
  { min: 60, max: 69,  grade: '3', remark: 'HIGH' },
  { min: 55, max: 59,  grade: '4', remark: 'HIGH AVERAGE' },
  { min: 50, max: 54,  grade: '5', remark: 'AVERAGE' },
  { min: 40, max: 49,  grade: '6', remark: 'LOW AVERAGE' },
  { min: 35, max: 39,  grade: '7', remark: 'LOW' },
  { min: 30, max: 34,  grade: '8', remark: 'LOWER' },
  { min: 0,  max: 29,  grade: '9', remark: 'LOWEST' }
];

export const LETTER_GRADING_SCALE = [
  { min: 80, max: 100, grade: 'A', remark: 'EXCELLENT' },
  { min: 70, max: 79,  grade: 'B', remark: 'VERY GOOD' },
  { min: 60, max: 69,  grade: 'C', remark: 'GOOD' },
  { min: 50, max: 59,  grade: 'D', remark: 'CREDIT' },
  { min: 40, max: 49,  grade: 'E', remark: 'PASS' },
  { min: 0,  max: 39,  grade: 'F', remark: 'FAIL' }
];

export const DEFAULT_GRADING_SCALE = BECE_GES_GRADING_SCALE;

/**
 * Evaluates the total score against the dynamic grading scale.
 * @param {number} total - The total score (0 - 100).
 * @param {Array} gradingScale - Array of grading tiers sorted descending by min score.
 */
export const calculateGrade = (total, gradingScale = []) => {
  const safeTotal = Math.min(100, Math.max(0, Number(total) || 0));
  const activeScale = (Array.isArray(gradingScale) && gradingScale.length > 0) ? gradingScale : DEFAULT_GRADING_SCALE;

  for (const tier of activeScale) {
    if (safeTotal >= Number(tier.min)) {
      return { grade: tier.grade, remark: tier.remark };
    }
  }

  const lowest = activeScale[activeScale.length - 1];
  return { grade: lowest?.grade || '9', remark: lowest?.remark || 'LOWEST' };
};
