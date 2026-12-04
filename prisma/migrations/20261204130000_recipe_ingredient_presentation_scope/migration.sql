-- Insumos de receta ligados a una presentación del insumo producido.
ALTER TABLE "RecipeIngredient"
    ADD COLUMN "scopePresentationId" TEXT;

CREATE INDEX "RecipeIngredient_recipeId_scopePresentationId_idx"
    ON "RecipeIngredient"("recipeId", "scopePresentationId");

CREATE INDEX "RecipeIngredient_scopePresentationId_idx"
    ON "RecipeIngredient"("scopePresentationId");

ALTER TABLE "RecipeIngredient"
    ADD CONSTRAINT "RecipeIngredient_scopePresentationId_fkey"
    FOREIGN KEY ("scopePresentationId") REFERENCES "IngredientPresentation"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
