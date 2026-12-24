import { describe, expect, it } from 'vitest'
import { PureJsReader } from '@ap/documents'

describe('the Excel reader', () => {
  it('keeps every value in its column and says what is hidden or has no value', async () => {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Order')
    ws.addRow(['Code', 'Note', 'Qty', 'Internal'])
    ws.addRow(['A-1', null, 5, 'x'])
    ws.addRow(['A-2', 'spare', 7])
    ws.getRow(3).hidden = true
    ws.getColumn(4).hidden = true
    ws.getCell('C4').value = { formula: 'C2+C3' } as never
    const r = await new PureJsReader().read({ data: new Uint8Array(await wb.xlsx.writeBuffer()), filename: 'o.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    expect(r.pages[0].text.split('\n').slice(0, 3)).toEqual(['Code\tNote\tQty\tInternal', 'A-1\t\t5\tx', 'A-2\tspare\t7'])
    expect(r.warnings).toEqual(['sheet "Order": row 3 is hidden', 'sheet "Order": column D is hidden', 'sheet "Order": no value was saved for the formula in C4'])
  })
})
