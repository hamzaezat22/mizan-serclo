import os

# ===== 1) الويب: كل الأزرار الناقصة تنضاف مقفولة بمفاتيحها =====
p = 'api/index.js'
raw = open(p, 'rb').read()
bom = raw.startswith(b'\xef\xbb\xbf')
t = raw.decode('utf-8-sig')
crlf = '\r\n' in t
t = t.replace('\r\n', '\n')

start = t.find('    var LOCKED_ACTIONS = {')
end = t.find('};', start) + 2
assert start > 0 and end > start

new_map = """    var LOCKED_ACTIONS = {
        'tab-dash': [['تجميد اليومية', 'Day_Freeze'], ['إلغاء تجميد يومية', 'Day_Reopen'], ['اعتماد أجهزة الموبايل', 'Devices_Approve'], ['تصدير Excel', 'Export_Excel']],
        'tab-pos': [['عمل مرتجع فاتورة', 'POS_ReturnInvoice'], ['الدخول بدون وردية', 'Enter_Without_Shift'], ['طباعة المستندات', 'Print_Docs']],
        'tab-sales-reg': [['تعديل فاتورة', 'Sales_EditInvoice'], ['حذف فاتورة', 'Sales_DeleteInvoice'], ['تصدير Excel', 'Export_Excel'], ['طباعة المستندات', 'Print_Docs']],
        'tab-pending': [['تعديل فاتورة آجلة', 'Sales_EditInvoice'], ['حذف فاتورة', 'Sales_DeleteInvoice']],
        'tab-col': [['سند تحصيل جديد', 'Collections_Add'], ['تعديل سند', 'Collections_Edit'], ['حذف سند', 'Collections_Delete'], ['طباعة المستندات', 'Print_Docs']],
        'tab-exp': [['مصروف جديد', 'Expenses_Add'], ['تعديل مصروف', 'Expenses_Edit'], ['حذف مصروف', 'Expenses_Delete'], ['حقن نقدية', 'Treasury_CashInjection'], ['صرف رواتب', 'Expenses_PaySalary'], ['سند صرف', 'Treasury_PaymentVoucher']],
        'tab-pur': [['فاتورة مشتريات جديدة', 'Purchases_Add'], ['حذف فاتورة مشتريات', 'Purchases_Delete']],
        'tab-load': [['سيارة جديدة', 'Vehicles_Add'], ['تعديل سيارة', 'Vehicles_Edit'], ['حذف سيارة', 'Vehicles_Delete'], ['تصفية السيارة', 'Vehicles_Settle'], ['سلفة على سيارة', 'Vehicles_Advance'], ['تحويل سيارة لعميل', 'Vehicles_Transfer'], ['أرشفة سيارة', 'Vehicles_Archive']],
        'tab-settle': [['تعديل سعر التصفية', 'Edit_Settlement_Price'], ['تسجيل هالك', 'Loads_AddWastage']],
        'tab-crate': [['تسليم صندوق', 'Crates_Add'], ['تعديل حركة', 'Crates_Edit'], ['حذف حركة', 'Crates_Delete']],
        'tab-bank': [['إدارة الحسابات', 'Banking_AccountsManage'], ['إدارة الشيكات', 'Checks_Manage']],
        'tab-master': [['إضافة عميل', 'MasterData'], ['تعديل بيانات عميل', 'Master_Customers_Edit'], ['إضافة مورد', 'Suppliers_Add'], ['تعديل مورد', 'Suppliers_Update'], ['تعديل بيانات مورد', 'Master_Suppliers_Edit'], ['حذف مورد', 'Suppliers_Delete'], ['إضافة صنف', 'Items_Add'], ['تعديل صنف', 'Items_Update'], ['حذف صنف', 'Items_Delete'], ['إضافة درجة', 'Grades_Add'], ['حذف درجة', 'Grades_Delete'], ['إضافة نوع صندوق', 'CrateTypes_Add'], ['تعديل نوع صندوق', 'CrateTypes_Update'], ['حذف نوع صندوق', 'CrateTypes_Delete'], ['حذف من البيانات الأساسية', 'MasterData_Delete'], ['استيراد من Excel', 'Import_Excel'], ['إدارة المستخدمين', 'Settings_Users']],
        'tab-statement': [['طباعة المستندات', 'Print_Docs'], ['تصدير Excel', 'Export_Excel']],
        'tab-overdue': [['تعديل سقف الائتمان', 'Overdue'], ['طباعة المستندات', 'Print_Docs']],
        'tab-shift': [['فتح وردية', 'Shift_OpenClose'], ['تقفيل وردية', 'Shift_OpenClose']],
        'tab-shifthist': [['إعادة فتح وردية مقفولة', 'Shift_Reopen']],
        'tab-settlements': [['تنفيذ تسوية أو مقاصة', 'Settlements_Execute'], ['إقفال السنة المالية', 'Fiscal_CloseYear']],
        'tab-archive': [['استرجاع من الأرشيف', 'Archive_Restore'], ['استرجاع قيد من الأرشيف', 'Archive_RestoreEntry'], ['ترحيل يدوي', 'Manual_Archive']],
        'tab-deleted': [['استرجاع سجل', 'DeletedRecords']],
        'tab-printer': [['تعديل إعدادات الطباعة', 'Settings_Printers'], ['طباعة المستندات', 'Print_Docs']],
        'tab-shop': [['تعديل الضريبة', 'Settings_Vat']],
        'tab-eta': [['إعدادات الهوية التجارية', 'Settings_Identity']],
        'tab-settings': [['إعدادات الهوية التجارية', 'Settings_Identity'], ['إضافة مستخدم', 'Users_Add'], ['تعديل مستخدم', 'Users_Update'], ['حذف مستخدم', 'Users_Delete'], ['إدارة المستخدمين والصلاحيات', 'Settings_Users'], ['إضافة موظف', 'Employees_Add'], ['تعديل موظف', 'Employees_Update'], ['حذف موظف', 'Employees_Delete'], ['اعتماد أجهزة الموبايل', 'Devices_Approve'], ['مصمم الفواتير والقوالب', 'Settings_InvoiceDesigner'], ['إعداد الموازين', 'Settings_Scales'], ['إنشاء نسخة احتياطية محلية', 'Backup_Create'], ['استرجاع نسخة احتياطية محلية', 'Backup_Restore'], ['إنشاء شاشة مخصصة', 'CustomScreens_Create'], ['إدخال بيانات شاشة مخصصة', 'CustomScreens_Data'], ['حذف شاشة مخصصة', 'CustomScreens_Delete']],
        'tab-ai': [['تدريب الذكاء الاصطناعي', 'AI_Train'], ['إصلاح قواعد الذكاء الاصطناعي', 'AI_FixRules'], ['تصفير الذكاء الاصطناعي', 'AI_Reset'], ['تنفيذ أوامر SQL', 'Run_SQL']],
        'tab-dashprofits': [['إقفال السنة المالية', 'Fiscal_CloseYear'], ['تصدير Excel', 'Export_Excel']],
        'tab-stock': [['تحويل مخزون', 'FloorStock']],
        'tab-wb': [['تذكرة بسكول', 'Treasury_WeighbridgeTicket']],
        'tab-log': [['تصدير Excel', 'Export_Excel']]
    };"""
t = t[:start] + new_map + t[end:]

if crlf:
    t = t.replace('\n', '\r\n')
d = t.encode('utf-8')
d = (b'\xef\xbb\xbf' + d) if bom else d
open(p + '.tmp', 'wb').write(d)
os.replace(p + '.tmp', p)
print('web locked buttons complete')
