# nohead (Python)

```python
from nohead import NoHead
with NoHead(browser="chrome", session="py") as nh:
    nh.open("https://example.com")
    print(nh.snapshot()["snapshot"])
    imgs = nh.media(kind=["image"], min_width=600)["items"]
    print(nh.download(items=imgs, dir="example"))
```
