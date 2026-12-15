import { describe, it, expect, vi } from 'vitest'
vi.mock('element-plus', () => ({ ElMessage: {} }))

import { cost, csvCell, duration, termsLabel } from '../commerce'

describe('销售展示与流水导出', () => {
  it('按分计算客户应付金额', () => {
    expect(cost('38.60', 2)).toBe('¥77.20')
    expect(cost('0.29', 3)).toBe('¥0.87')
  })

  it('期限及换绑按交付规则展示', () => {
    expect(duration({ duration_type:'months', duration_value:2 })).toBe('60 天')
    expect(duration({ duration_type:'years', duration_value:2 })).toBe('730 天')
    const frozen = termsLabel({ duration_type:'days', duration_value:30, renewable:0, transfer_limit:0 })
    expect(frozen).toContain('不可换绑')
    expect(frozen).toContain('不可续费')
  })

  it('CSV 转义引号、换行和带空格的公式', () => {
    for (const input of ['=1+2',' +3','\t-5','\r\n@abc']) {
      expect(csvCell(input)).toBe('"\'' + input + '"')
    }
    expect(csvCell('软件,"个人"\n授权')).toBe('"软件,""个人""\n授权"')
    expect(csvCell(null)).toBe('""')
  })
})
