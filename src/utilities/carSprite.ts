import carImg from '../assets/car.png';

/**
 * The car sprite shared by the two 2D games (highway and circuit): the car
 * image under a colour mask, with the label pre-rendered below it. Both
 * games build their cars from one asset at one size, so the mask paint, the
 * label render and the blit live here once. The label is rendered when it is
 * set, never per frame.
 */
export class CarSprite {
  /** the label straddles the sprite bottom, past the sprite box */
  static readonly LABEL_OVERHANG = 20;

  #img: HTMLImageElement;
  #mask: HTMLCanvasElement;
  #labelCanvas: HTMLCanvasElement;
  #color = '';
  #label = '';
  /** color the mask currently holds, it is only repainted when that moves */
  #maskColor = '';

  constructor(
    public readonly width: number,
    public readonly height: number,
    color: string,
    label: string,
  ) {
    this.#img = new Image();
    this.#img.src = carImg;

    this.#mask = document.createElement('canvas');
    this.#mask.width = width;
    this.#mask.height = height;

    this.#labelCanvas = document.createElement('canvas');
    this.#labelCanvas.width = width;
    this.#labelCanvas.height = height + CarSprite.LABEL_OVERHANG;

    this.#img.onload = () => this.#paintMask();
    this.setColor(color);
    this.setLabel(label);
  }

  get color(): string {
    return this.#color;
  }

  get label(): string {
    return this.#label;
  }

  /** the accent can move at runtime, a mixed brain blends the brains it uses */
  setColor(color: string) {
    if (color === this.#color) return;
    this.#color = color;
    this.#paintMask();
  }

  /** the label is pre-rendered, so setting it repaints this one canvas */
  setLabel(label: string) {
    this.#label = label;
    const labelCtx = this.#labelCanvas.getContext('2d');
    if (!labelCtx) return;
    labelCtx.clearRect(
      0,
      0,
      this.width,
      this.height + CarSprite.LABEL_OVERHANG,
    );
    labelCtx.font = 'bold 11px serif';
    labelCtx.textAlign = 'center';
    labelCtx.textBaseline = 'middle';
    labelCtx.fillStyle = 'rgba(0,0,0, 1)';
    // canvas y maps to the local sprite space: height + 3 sits at
    // height - 22 once the canvas is blitted half a sprite height up
    labelCtx.fillText(label, this.width * 0.5, this.height + 3);
  }

  /** blit at the current origin: the tinted mask (unless damaged), the car
   *  image, then the label */
  draw(ctx: CanvasRenderingContext2D, damaged: boolean) {
    if (!damaged) {
      ctx.drawImage(
        this.#mask,
        -this.width * 0.5,
        -this.height * 0.5,
        this.width,
        this.height,
      );
      ctx.globalCompositeOperation = 'multiply';
    }
    ctx.drawImage(
      this.#img,
      -this.width * 0.5,
      -this.height * 0.5,
      this.width,
      this.height,
    );
    ctx.drawImage(
      this.#labelCanvas,
      -this.width * 0.5,
      -this.height * 0.5,
      this.width,
      this.height + CarSprite.LABEL_OVERHANG,
    );
  }

  #paintMask() {
    if (!this.#img.complete || this.#maskColor === this.#color) return;
    this.#maskColor = this.#color;

    const maskCtx = this.#mask.getContext('2d');
    if (!maskCtx) return;
    maskCtx.globalCompositeOperation = 'source-over';
    maskCtx.clearRect(0, 0, this.width, this.height);
    maskCtx.fillStyle = this.#color;
    maskCtx.fillRect(0, 0, this.width, this.height);

    maskCtx.globalCompositeOperation = 'destination-atop';
    maskCtx.drawImage(this.#img, 0, 0, this.width, this.height);
  }
}
