/** In its list of results Google shortens "Italian restaurant" and describes hotels in a sentence. */
const CUISINE = /^(italian|chinese|mexican|indian|american|japanese|peruvian|seafood|sushi|pakistani|greek|mediterranean|kosher|dominican|thai|ecuadorian|colombian|korean|turkish|asian fusion|asian|lebanese|new american|caribbean|halal|afghani|spanish|haitian|middle eastern|guatemalan|portuguese|latin american|salvadoran|french|central american|filipino|jamaican|pizza|breakfast|brunch|steak|hamburger|chicken|fast food|fine dining|buffet)$/i;
export function listedCategory(raw: string): string | null {
  const text = raw.trim();
  if (!text || /\d/.test(text)) return null;
  if (/^\S.* (hotel|motel|lodging|quarters|rooms)\b.* (with|featuring|offering|plus|near)\b|^[A-Z][\w-]+ (rooms|quarters)\b|^unfussy|, plus /i.test(text)) return 'Hotel';
  if (CUISINE.test(text)) return `${text} restaurant`;
  return text;
}

export const PRICE = /^(\$|€|£|Rs)\s?[\d,]+ (to|or above)/;
export const PHONE = /(\+\d[\d ().-]{6,}\d(?: ext\. \d+)?)$/;


/** What Google writes as small labels on a result: a price range, an entrance, and comforts, which only hotels have. */
export function facts(labels: readonly string[]): { price: string | undefined; amenities: Record<string, string[]> | null; isHotel: boolean } {
  const access = labels.filter((l) => l === 'Wheelchair accessible entrance');
  const comforts = labels.filter((l) => / available$/.test(l));
  return {
    price: labels.find((l) => PRICE.test(l)),
    amenities: access.length || comforts.length ? { ...(access.length ? { Accessibility: access } : {}), ...(comforts.length ? { Amenities: comforts } : {}) } : null,
    isHotel: comforts.length > 0,
  };
}
