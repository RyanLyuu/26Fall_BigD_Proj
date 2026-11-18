import { useMemo } from 'react';
import { Button, Segmented, Select } from 'antd';
import { LeftOutlined, RightOutlined } from '@ant-design/icons';
import { useAnalysisStore } from '../store/useAnalysisStore';
import { eventLayers } from '../lib/eventLayers';
import type { OceanVariable } from '../types';

type EventFactor = OceanVariable | 'all';

export default function SelectionBar() {
  const s = useAnalysisStore();
  const demo = s.sourceMode === 'demo';
  const frames = useMemo(() => s.index?.frames.filter(frame => frame.mode === s.timeMode) ?? [], [s.index, s.timeMode]);
  const dates = useMemo(() => demo ? [s.date] : [...new Set(frames.filter(frame => frame.depth === s.depth).map(frame => frame.date))].sort(), [demo, frames, s.date, s.depth]);
  const dateIndex = dates.indexOf(s.date);
  const allSelected = s.selectedLayers.length === eventLayers.length;
  const selectedFactors: EventFactor[] = allSelected ? ['all'] : [...new Set(s.selectedLayers.flatMap(layer => layer.split('_') as OceanVariable[]))];
  const eventOptions = [
    {value: 'all', label: '全选', color: '#687386'},
    ...(['thetao', 'o2', 'ph'] as const).map(key => {
      const layer = eventLayers.find(layer => layer.key === key)!;
      return {value: key, label: layer.label, color: layer.colors[2], disabled: allSelected};
    }),
  ];

  function changeMode(timeMode: 'recent' | 'historical') {
    const available = s.index?.frames.filter(frame => frame.mode === timeMode) ?? [];
    const depth = available.some(frame => frame.depth === s.depth) ? s.depth : available[0]?.depth ?? s.depth;
    s.set({timeMode, date: '', depth});
  }

  return <section className="selection-bar" aria-label="事件与时间选择">
    <div className="selection-field event-selection">
      <label htmlFor="analysis-event">事件</label>
      <Select<EventFactor[]>
        id="analysis-event"
        aria-label="选择事件要素，可多选"
        mode="multiple"
        showSearch={false}
        allowClear
        value={selectedFactors}
        placeholder="选择事件要素"
        options={eventOptions}
        maxTagCount="responsive"
        maxTagPlaceholder={omitted => `+${omitted.length}`}
        tagRender={({label, value, isMaxTag}) => {
          const option = eventOptions.find(option => option.value === value);
          return <span className={`event-value${isMaxTag ? ' event-value-overflow' : ''}`}>
            {!isMaxTag && selectedFactors.indexOf(value) > 0 && <span className="event-value-plus" aria-hidden="true">+</span>}
            {option && value !== 'all' && <i style={{background: option.color}} aria-hidden="true"/>}
            <span>{label}</span>
          </span>;
        }}
        styles={{popup: {root: {minWidth: 'min(240px, calc(100vw - 32px))'}}}}
        optionRender={option => <span className="event-option"><i style={{background: option.data.color}}/>{option.label}</span>}
        onChange={s.setEventFactors}
      />
    </div>
    <div className="selection-field time-selection">
      <label htmlFor="analysis-time">时间</label>
      <div className="time-controls">
        <Segmented<'recent' | 'historical'>
          aria-label="选择时间尺度"
          options={[{label: '近期（日）', value: 'recent'}, {label: '历史（月）', value: 'historical'}]}
          value={s.timeMode}
          disabled={demo || !s.index}
          onChange={changeMode}
        />
        <div className="time-stepper">
          <Button type="text" icon={<LeftOutlined/>} aria-label="上一个时间切片" disabled={dateIndex <= 0} onClick={() => s.set({date: dates[dateIndex - 1]})}/>
          <Select<string>
            id="analysis-time"
            aria-label="选择时间"
            variant="borderless"
            showSearch
            optionFilterProp="label"
            value={s.date || undefined}
            placeholder="暂无可选时间"
            options={dates.map(date => ({label: s.timeMode === 'historical' ? date.slice(0, 7) : date, value: date}))}
            disabled={!dates.length || demo}
            onChange={date => s.set({date})}
            notFoundContent="没有匹配的时间"
          />
          <Button type="text" icon={<RightOutlined/>} aria-label="下一个时间切片" disabled={dateIndex < 0 || dateIndex >= dates.length - 1} onClick={() => s.set({date: dates[dateIndex + 1]})}/>
        </div>
      </div>
    </div>
  </section>;
}
