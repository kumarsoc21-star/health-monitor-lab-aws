from datetime import datetime, timezone

DEFAULT_STEP_GOAL = 10000
ELEVATED_HEART_RATE = 100
LOW_HEART_RATE = 50


def _float(value, default=0.0):
    if value is None:
        return default
    return float(value)


def build_insights(user_id, target_date, aggregates, heart_rate_samples):
    insights = []
    generated_at = datetime.now(timezone.utc).isoformat()

    steps_agg = next((a for a in aggregates if a.get('metricType') == 'steps' and a.get('date') == target_date), None)
    steps_total = _float(steps_agg.get('totalSum') if steps_agg else 0)
    progress_pct = min(100.0, round((steps_total / DEFAULT_STEP_GOAL) * 100, 1)) if DEFAULT_STEP_GOAL else 0.0

    insights.append({
        'insightKey': f'{target_date}#steps_goal',
        'insightType': 'steps_goal',
        'date': target_date,
        'title': 'Daily step goal',
        'summary': f'{int(steps_total)} of {DEFAULT_STEP_GOAL} steps ({progress_pct}%)',
        'data': {
            'stepsTotal': steps_total,
            'stepGoal': DEFAULT_STEP_GOAL,
            'progressPercent': progress_pct,
            'goalMet': steps_total >= DEFAULT_STEP_GOAL,
        },
        'generatedAt': generated_at,
    })

    score = int(min(100, progress_pct))
    level = 'high' if score >= 80 else 'moderate' if score >= 50 else 'low'
    insights.append({
        'insightKey': f'{target_date}#activity_score',
        'insightType': 'activity_score',
        'date': target_date,
        'title': 'Activity score',
        'summary': f'Activity score {score}/100 ({level})',
        'data': {'score': score, 'level': level},
        'generatedAt': generated_at,
    })

    week_steps = [
        _float(a.get('totalSum'))
        for a in aggregates
        if a.get('metricType') == 'steps' and a.get('date') != target_date
    ]
    week_avg = sum(week_steps) / len(week_steps) if week_steps else 0.0
    if week_avg > 0:
        delta_pct = round(((steps_total - week_avg) / week_avg) * 100, 1)
        direction = 'up' if delta_pct > 5 else 'down' if delta_pct < -5 else 'stable'
    else:
        delta_pct = 0.0
        direction = 'stable'

    insights.append({
        'insightKey': f'{target_date}#weekly_trend',
        'insightType': 'weekly_trend',
        'date': target_date,
        'title': 'Weekly steps trend',
        'summary': f'Today vs 7-day avg: {direction} ({delta_pct:+.1f}%)',
        'data': {
            'todaySteps': steps_total,
            'sevenDayAverageSteps': round(week_avg, 1),
            'deltaPercent': delta_pct,
            'direction': direction,
        },
        'generatedAt': generated_at,
    })

    if heart_rate_samples:
        latest_hr = _float(heart_rate_samples[-1].get('value'))
        avg_hr = sum(_float(s.get('value')) for s in heart_rate_samples) / len(heart_rate_samples)
        if latest_hr >= ELEVATED_HEART_RATE:
            status = 'elevated'
            summary = f'Latest heart rate elevated at {int(latest_hr)} bpm'
        elif latest_hr <= LOW_HEART_RATE:
            status = 'low'
            summary = f'Latest heart rate low at {int(latest_hr)} bpm'
        else:
            status = 'normal'
            summary = f'Heart rate in normal range ({int(latest_hr)} bpm)'

        insights.append({
            'insightKey': f'{target_date}#heart_rate',
            'insightType': 'heart_rate',
            'date': target_date,
            'title': 'Heart rate check',
            'summary': summary,
            'data': {
                'latestBpm': latest_hr,
                'averageBpm': round(avg_hr, 1),
                'sampleCount': len(heart_rate_samples),
                'status': status,
            },
            'generatedAt': generated_at,
        })

    for insight in insights:
        insight['userId'] = user_id

    return insights
