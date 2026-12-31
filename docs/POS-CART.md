# POS — Cart panel layout / چیدمان سبد فروش در صفحه POS

## English

The POS screen (`/pos`) has two columns on desktop:

- **Left:** the product grid and search bar.
- **Right:** the cart panel with customer, bonus, items, totals and actions.

### Cart panel height and scrolling

- The cart panel does **not** stretch to match the height of the product grid
  on the left. It is as tall as its own content.
- When the cart has a few items, the whole panel is visible with no scroll bar
  inside it.
- The panel stays inside the screen height. It is capped at the viewport
  height minus the header, and it stays in place (sticky) while the product
  grid scrolls.
- Only the **items list** scrolls, and only when many products are added to
  the cart. The cart header, customer rows, totals and action buttons stay
  visible.

### Phones and tablets

On small screens the cart is a bottom sheet. It opens from the bottom, takes
up at most 90% of the screen height, and the items list scrolls inside it.
The right-column rules above apply to desktop layout only.

### Files

- `src/app/(dashboard)/pos/pos-client.tsx` — cart panel classes:
  `lg:self-start`, `lg:sticky lg:top-20`, `lg:max-h-[calc(100dvh-6rem)]`,
  and the items list wrapper `min-h-0 flex-1 overflow-auto`.

---

## دری

صفحه فروش (POS) در حالت دسکتاپ دو ستون دارد:

- **طرف چپ:** جدول محصولات و نوار جستجو.
- **طرف راست:** سبد فروش که شامل مشتری، امتیاز (بونس)، اقلام، مجموعه و دکمه‌های کار است.

### ارتفاع و اسکرول سبد فروش

- سبد فروش به اندازه جدول محصولات در طرف چپ کشیده **نمی‌شود**. ارتفاع آن
  فقط به اندازه محتوای خودش است.
- وقتی چند قلم در سبد باشد، تمام سبد دیده می‌شود و نوار اسکرول ندارد.
- سبد در داخل صفحه می‌ماند. ارتفاع آن به اندازه صفحه منهای هدر محدود است و
  هنگام اسکرول جدول محصولات در جای خود ثابت (sticky) می‌ماند.
- فقط **فهرست اقلام** اسکرول می‌شود، و آن هم تنها زمانی که محصولات زیادی به
  سبد اضافه شود. سر سبد، ردیف مشتری، مجموعه و دکمه‌های کار همیشه دیده می‌شوند.

### موبایل و تبلت

در صفحه‌های کوچک سبد به شکل برگه از پایین صفحه باز می‌شود. حداکثر ۹۰٪ ارتفاع
صفحه را می‌گیرد و فهرست اقلام در داخل آن اسکرول می‌شود. قواعد ستون راست که
بالا گفته شد فقط برای حالت دسکتاپ است.

### فایل‌ها

- `src/app/(dashboard)/pos/pos-client.tsx` — کلاس‌های سبد فروش:
  `lg:self-start`، `lg:sticky lg:top-20`، `lg:max-h-[calc(100dvh-6rem)]`
  و بسته فهرست اقلام: `min-h-0 flex-1 overflow-auto`.
