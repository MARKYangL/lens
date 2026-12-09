# Camera reference thumbnails

One file per camera in `cameras.json`: a 160 px wide, 8-bit grayscale, headerless image
(`<id>.gray`, width × height bytes) of a car-free median frame. The traffic page compares the live
view's edges against it to notice that a pan-tilt-zoom camera has been turned away from the view it
was calibrated on, and stops measuring until it is back.

These thumbnails are the only images kept from the live cameras. No video, frames or plates are stored.
